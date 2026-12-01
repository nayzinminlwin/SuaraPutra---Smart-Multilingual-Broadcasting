import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseClient } from '../../src/database/client.js';
import { MigrationRunner } from '../../src/database/migrator.js';
import { AnnouncementRepository } from '../../src/database/repositories/announcement.repo.js';
import { DeliveryJobRepository } from '../../src/database/repositories/delivery-job.repo.js';
import { DeliveryAttemptRepository } from '../../src/database/repositories/delivery-attempt.repo.js';
import { EventLogRepository } from '../../src/database/repositories/event-log.repo.js';
import { SourceMessageRepository } from '../../src/database/repositories/source-message.repo.js';
import { DuplicateRecordError } from '../../src/shared/errors.js';
import type { AnnouncementInput, DeliveryJobInput, SourceMessageInput } from '../../src/shared/types.js';

const source = (id: string, timestampMs: number): SourceMessageInput => ({
  id, chatJid: '100@g.us', messageId: `wa-${id}`, senderJid: 'person@s.whatsapp.net',
  timestampMs, messageKind: 'TEXT', textContent: `Synthetic ${id}`, contentHash: `hash-${id}`,
  rawPayloadJson: '{}'
});

const announcement = (id: string, sourceId: string, timestampMs: number): AnnouncementInput => ({
  id, primarySourceMessageId: sourceId, sourceTimestampMs: timestampMs,
  classification: 'announcement', evaluationScore: 8, status: 'queued', payloadType: 'TEXT'
});

const job = (id: string, announcementId: string, seq: number, timestampMs: number, languageOrder: 1 | 2 | 3 | 4): DeliveryJobInput => ({
  id, announcementId, announcementSeq: seq, sourceTimestampMs: timestampMs,
  languageCode: (['ms', 'en', 'zh-CN', 'ta'] as const)[languageOrder - 1],
  languageOrder, targetGroupJid: `${languageOrder}@g.us`, payloadType: 'TEXT',
  textContent: `Translation ${id}`, idempotencyKey: `key-${id}`
});

describe('Phase 1 SQLite persistence', () => {
  const resources: Array<{ client: DatabaseClient; directory: string }> = [];

  afterEach(() => {
    for (const resource of resources.splice(0)) {
      resource.client.close();
      rmSync(resource.directory, { recursive: true, force: true });
    }
  });

  function createDatabase(): DatabaseClient {
    const directory = mkdtempSync(join(tmpdir(), 'suaraputra-phase1-'));
    const client = new DatabaseClient(join(directory, 'test.sqlite'));
    new MigrationRunner(client).migrate();
    resources.push({ client, directory });
    return client;
  }

  it('enables WAL and the required checkpoint pragma', () => {
    const client = createDatabase();
    expect(client.database.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(client.database.pragma('wal_autocheckpoint', { simple: true })).toBe(2000);
    expect(client.database.pragma('foreign_keys', { simple: true })).toBe(1);
  });

  it('assigns monotonic source and announcement sequences and rejects duplicate source identity', () => {
    const client = createDatabase();
    const sources = new SourceMessageRepository(client);
    const announcements = new AnnouncementRepository(client);
    const first = sources.insert(source('source-1', 1000));
    const second = sources.insert(source('source-2', 2000));
    expect(second.ingestionSeq).toBe(first.ingestionSeq + 1);
    expect(() => sources.insert(source('source-duplicate', 3000))).not.toThrow();
    expect(() => sources.insert({ ...source('source-3', 4000), messageId: 'wa-source-1' }))
      .toThrow(DuplicateRecordError);
    const firstAnnouncement = announcements.create(announcement('announcement-1', first.id, 1000));
    const secondAnnouncement = announcements.create(announcement('announcement-2', second.id, 2000));
    expect(secondAnnouncement.announcementSeq).toBe(firstAnnouncement.announcementSeq + 1);
  });

  it('polls delivery jobs in chronological announcement and language order', () => {
    const client = createDatabase();
    const sources = new SourceMessageRepository(client);
    const announcements = new AnnouncementRepository(client);
    const jobs = new DeliveryJobRepository(client);
    sources.insert(source('source-a', 2000));
    sources.insert(source('source-b', 1000));
    const first = announcements.create(announcement('announcement-a', 'source-a', 2000));
    const second = announcements.create(announcement('announcement-b', 'source-b', 1000));
    jobs.insertAtomic([
      job('job-a4', first.id, first.announcementSeq, 2000, 4),
      job('job-b2', second.id, second.announcementSeq, 1000, 2),
      job('job-a1', first.id, first.announcementSeq, 2000, 1),
      job('job-b1', second.id, second.announcementSeq, 1000, 1)
    ]);
    expect([jobs.pollNext()?.id, jobs.pollNext()?.id]).toEqual(['job-b1', 'job-b1']);
    const claimed = jobs.claimNext('test-worker');
    expect(claimed?.id).toBe('job-b1');
    expect(claimed?.status).toBe('sending');
    expect(jobs.pollNext()?.id).toBe('job-b2');
  });

  it('rolls back an atomic four-job insert when one job violates idempotency', () => {
    const client = createDatabase();
    const sources = new SourceMessageRepository(client);
    const announcements = new AnnouncementRepository(client);
    const jobs = new DeliveryJobRepository(client);
    sources.insert(source('source-1', 1000));
    const created = announcements.create(announcement('announcement-1', 'source-1', 1000));
    const inputs = [
      job('job-1', created.id, created.announcementSeq, 1000, 1),
      job('job-2', created.id, created.announcementSeq, 1000, 2),
      job('job-3', created.id, created.announcementSeq, 1000, 3),
      { ...job('job-4', created.id, created.announcementSeq, 1000, 4), idempotencyKey: 'key-job-1' }
    ];
    expect(() => jobs.insertAtomic(inputs)).toThrow(DuplicateRecordError);
    expect(client.database.prepare('SELECT COUNT(*) AS count FROM delivery_jobs').get()).toEqual({ count: 0 });
  });

  it('keeps fresh leases active and refuses terminal delivery transitions from pending', () => {
    const client = createDatabase();
    const sources = new SourceMessageRepository(client);
    const announcements = new AnnouncementRepository(client);
    const jobs = new DeliveryJobRepository(client);
    sources.insert(source('source-1', 1000));
    const created = announcements.create(announcement('announcement-1', 'source-1', 1000));
    jobs.insert(job('job-1', created.id, created.announcementSeq, 1000, 1));

    expect(() => jobs.markSent('job-1', 'outgoing-1')).toThrow('Delivery job not found');
    const claimed = jobs.claimNext('worker-1', 45);
    expect(claimed?.status).toBe('sending');
    expect(claimed?.leaseExpiresAt).toMatch(/T/);
    expect(jobs.recoverExpiredSending()).toBe(0);
    jobs.markSent('job-1', 'outgoing-1');
    expect(jobs.findById('job-1')?.status).toBe('sent');
    expect(jobs.recoverExpiredSending()).toBe(0);
  });

  it('applies the delivery-attempt migration and preserves attempt history', () => {
    const client = createDatabase();
    const sources = new SourceMessageRepository(client);
    const announcements = new AnnouncementRepository(client);
    const jobs = new DeliveryJobRepository(client);
    const attempts = new DeliveryAttemptRepository(client);
    const persistedSource = sources.insert(source('source-attempt', 1000));
    const createdAnnouncement = announcements.create(announcement(
      'announcement-attempt', persistedSource.id, 1000
    ));
    jobs.insert(job('job-attempt', createdAnnouncement.id, createdAnnouncement.announcementSeq, 1000, 1));

    expect(client.database.prepare(
      "SELECT version FROM _migrations ORDER BY version"
    ).all()).toEqual([
      { version: '001_initial_schema' },
      { version: '002_delivery_attempts' },
      { version: '003_remediation' },
      { version: '004_failed_delivery_requeue' }
    ]);

    const first = attempts.start({
      id: 'attempt-1',
      deliveryJobId: 'job-attempt'
    });

    expect(first.status).toBe('started');
    expect(attempts.markFailed('attempt-1', 'transient', 'SOCKET_CLOSED', 'Synthetic failure').status)
      .toBe('failed');

    const second = attempts.start({
      id: 'attempt-2',
      deliveryJobId: 'job-attempt'
    });
    expect(attempts.markSent('attempt-2', 'outgoing-2').outgoingMessageId).toBe('outgoing-2');
    expect(attempts.listForJob('job-attempt').map((attempt) => attempt.attemptNumber))
      .toEqual([1, 2]);
    expect(attempts.listForJob('job-attempt')[0]?.completedAt).toMatch(/T/);
  });

  it('upgrades a Phase 5 database without changing existing delivery jobs', () => {
    const directory = mkdtempSync(join(tmpdir(), 'suaraputra-phase1-upgrade-'));
    const client = new DatabaseClient(join(directory, 'test.sqlite'));
    resources.push({ client, directory });
    client.exec(readFileSync(
      join(process.cwd(), 'src', 'database', 'migrations', '001_initial_schema.sql'),
      'utf8'
    ));
    client.prepare('CREATE TABLE IF NOT EXISTS _migrations (version TEXT PRIMARY KEY)').run();
    client.prepare('INSERT INTO _migrations (version) VALUES (?)').run('001_initial_schema');

    const sources = new SourceMessageRepository(client);
    const announcements = new AnnouncementRepository(client);
    const jobs = new DeliveryJobRepository(client);
    const persistedSource = sources.insert(source('source-upgrade', 1000));
    const createdAnnouncement = announcements.create(announcement(
      'announcement-upgrade', persistedSource.id, 1000
    ));
    jobs.insert(job('job-upgrade', createdAnnouncement.id, createdAnnouncement.announcementSeq, 1000, 1));
    const failedJob = jobs.insert(job(
      'job-upgrade-failed', createdAnnouncement.id, createdAnnouncement.announcementSeq, 1000, 2
    ));
    client.prepare(`
      UPDATE delivery_jobs
      SET status = 'failed_permanent', attempts = 3, last_error_code = 'LEGACY_FAILURE',
          updated_at = '2026-11-20T11:00:00.000Z'
      WHERE id = ?
    `).run(failedJob.id);

    new MigrationRunner(client).migrate();

    expect(client.database.prepare(
      'SELECT id, status FROM delivery_jobs WHERE id = ?'
    ).get('job-upgrade')).toEqual({ id: 'job-upgrade', status: 'pending' });
    expect(client.database.prepare(`
      SELECT status, attempts, last_error_code, failed_permanently_at
      FROM delivery_jobs
      WHERE id = ?
    `).get(failedJob.id)).toEqual({
      status: 'failed_permanent',
      attempts: 3,
      last_error_code: 'LEGACY_FAILURE',
      failed_permanently_at: '2026-11-20T11:00:00.000Z'
    });
    expect(client.database.prepare(
      "SELECT version FROM _migrations ORDER BY version"
    ).all()).toEqual([
      { version: '001_initial_schema' },
      { version: '002_delivery_attempts' },
      { version: '003_remediation' },
      { version: '004_failed_delivery_requeue' }
    ]);
  });

  it('allocates increasing attempt history and prevents duplicate IDs or reopening a closed attempt', () => {
    const client = createDatabase();
    const sources = new SourceMessageRepository(client);
    const announcements = new AnnouncementRepository(client);
    const jobs = new DeliveryJobRepository(client);
    const attempts = new DeliveryAttemptRepository(client);
    const persistedSource = sources.insert(source('source-duplicate-attempt', 1000));
    const createdAnnouncement = announcements.create(announcement(
      'announcement-duplicate-attempt', persistedSource.id, 1000
    ));
    jobs.insert(job(
      'job-duplicate-attempt', createdAnnouncement.id, createdAnnouncement.announcementSeq, 1000, 1
    ));

    const first = attempts.start({
      id: 'attempt-duplicate-1',
      deliveryJobId: 'job-duplicate-attempt'
    });
    const second = attempts.start({
      id: 'attempt-duplicate-2',
      deliveryJobId: 'job-duplicate-attempt'
    });
    expect([first.attemptNumber, second.attemptNumber]).toEqual([1, 2]);
    expect(() => attempts.start({
      id: 'attempt-duplicate-1',
      deliveryJobId: 'job-duplicate-attempt'
    })).toThrow(DuplicateRecordError);
    attempts.markUncertain('attempt-duplicate-1', 'ambiguous', 'TIMEOUT', 'Synthetic timeout');
    expect(() => attempts.markSent('attempt-duplicate-1', 'late-outgoing')).toThrow(
      'Started delivery attempt not found'
    );
  });

  it('persists only allowlisted event details and drops message content and group identifiers', () => {
    const client = createDatabase();
    const events = new EventLogRepository(client);
    const eventId = events.append({
      eventType: 'SYNTHETIC_FAILURE',
      level: 'ERROR',
      details: {
        attemptId: '4a62f922-17ac-4636-8e02-9d6fdb0e74c8',
        workerId: 'dispatcher-c88c317c-b67f-4b9e-9fd8-50a9b50f8609',
        errorCode: 'HTTP_503',
        status: 503,
        errorCount: 2,
        message: 'A source announcement with a private phone number',
        errors: ['https://private.example/registration'],
        targetGroupJid: '60123456789@g.us',
        nested: { content: 'must not persist' }
      }
    });

    const row = client.database.prepare(
      'SELECT details_json FROM event_logs WHERE id = ?'
    ).get(eventId) as { details_json: string };
    expect(JSON.parse(row.details_json)).toEqual({
      attemptId: '4a62f922-17ac-4636-8e02-9d6fdb0e74c8',
      workerId: 'dispatcher-c88c317c-b67f-4b9e-9fd8-50a9b50f8609',
      errorCode: 'HTTP_503',
      status: 503,
      errorCount: 2
    });

    const unsafeEventId = events.append({
      eventType: 'UNSAFE_CORRELATION_ID',
      level: 'INFO',
      details: {
        workerId: '60123456789',
        attemptId: 'source-message-id',
        errorCode: '60123456789',
        decision: 'https://private.example/path',
        from: '60123456789',
        to: 'https://private.example',
        outgoingMessageId: '60123456789',
        resolution: 'manual'
      }
    });
    const unsafeRow = client.database.prepare(
      'SELECT details_json FROM event_logs WHERE id = ?'
    ).get(unsafeEventId) as { details_json: string };
    expect(JSON.parse(unsafeRow.details_json)).toEqual({ resolution: 'manual' });
  });
});
