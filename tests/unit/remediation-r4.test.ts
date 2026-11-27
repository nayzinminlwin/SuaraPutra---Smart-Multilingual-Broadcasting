import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isProxy } from 'node:util/types';
import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseClient } from '../../src/database/client.js';
import { MigrationRunner } from '../../src/database/migrator.js';
import { AnnouncementRepository } from '../../src/database/repositories/announcement.repo.js';
import { DeliveryAttemptRepository } from '../../src/database/repositories/delivery-attempt.repo.js';
import { DeliveryJobRepository } from '../../src/database/repositories/delivery-job.repo.js';
import { SourceMessageRepository } from '../../src/database/repositories/source-message.repo.js';
import { TranslationRepository } from '../../src/database/repositories/translation.repo.js';
import { HealthMonitor } from '../../src/observability/health.js';
import { MockWhatsAppAdapter } from '../../src/whatsapp/mock-adapter.js';
import type { AnnouncementInput, SourceMessageInput } from '../../src/shared/types.js';

const sourceJid = '120000000001@g.us';

describe('remediation R4 database integrity', () => {
  const clients: DatabaseClient[] = [];
  const directories: string[] = [];

  afterEach(() => {
    for (const client of clients.splice(0)) client.close();
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  });

  function createDatabase() {
    const directory = mkdtempSync(join(tmpdir(), 'suaraputra-r4-'));
    directories.push(directory);
    const client = new DatabaseClient(join(directory, 'automation.sqlite'));
    clients.push(client);
    new MigrationRunner(client).migrate();
    return { client, directory };
  }

  it('instruments statements only when debug logging is enabled', () => {
    const directory = mkdtempSync(join(tmpdir(), 'suaraputra-r4-logging-'));
    directories.push(directory);
    const productionClient = new DatabaseClient(join(directory, 'production.sqlite'), {
      LOG_LEVEL: 'info',
      NODE_ENV: 'production'
    });
    const debugClient = new DatabaseClient(join(directory, 'debug.sqlite'), {
      LOG_LEVEL: 'debug',
      NODE_ENV: 'test'
    });
    clients.push(productionClient, debugClient);

    expect(isProxy(productionClient.prepare('SELECT 1'))).toBe(false);
    expect(isProxy(debugClient.prepare('SELECT 1'))).toBe(true);
  });

  function source(id: string, mediaLocalPath: string | null = null): SourceMessageInput {
    return {
      id,
      chatJid: sourceJid,
      messageId: id,
      senderJid: '60100000001@s.whatsapp.net',
      timestampMs: 1_000,
      messageKind: mediaLocalPath ? 'IMAGE_ONLY' : 'TEXT',
      textContent: mediaLocalPath ? null : `Synthetic ${id}`,
      contentHash: `hash-${id}`,
      mediaLocalPath,
      mediaMimeType: mediaLocalPath ? 'image/jpeg' : null,
      rawPayloadJson: '{}'
    };
  }

  function announcement(
    id: string,
    sourceMessageId: string,
    status: AnnouncementInput['status'],
    mediaLocalPath: string | null = null
  ): AnnouncementInput {
    return {
      id,
      primarySourceMessageId: sourceMessageId,
      sourceTimestampMs: 1_000,
      classification: 'announcement',
      evaluationScore: 8,
      status,
      payloadType: mediaLocalPath ? 'IMAGE_ONLY' : 'TEXT',
      mediaLocalPath,
      mediaMimeType: mediaLocalPath ? 'image/jpeg' : null
    };
  }

  it('creates a consistent pre-migration backup before applying pending SQL', () => {
    const directory = mkdtempSync(join(tmpdir(), 'suaraputra-r4-backup-'));
    directories.push(directory);
    const client = new DatabaseClient(join(directory, 'automation.sqlite'));
    clients.push(client);
    const migrations = join(directory, 'custom-migrations');
    mkdirSync(migrations);
    client.exec(`
      CREATE TABLE retained_data (value TEXT NOT NULL);
      INSERT INTO retained_data (value) VALUES ('synthetic');
      CREATE TABLE _migrations (version TEXT PRIMARY KEY);
      INSERT INTO _migrations (version) VALUES ('001_existing');
    `);
    writeFileSync(join(migrations, '001_existing.sql'), 'SELECT 1;');
    writeFileSync(join(migrations, '002_pending.sql'), 'CREATE TABLE pending_change (id INTEGER);');
    new MigrationRunner(client, undefined, migrations).migrate();

    const backupName = readdirSync(directory).find(name =>
      name.startsWith('automation.sqlite.backup-') && name.endsWith('.sqlite')
    );
    expect(backupName).toBeDefined();
    if (!backupName) throw new Error('Expected the pre-migration backup to be created');

    const backup = new DatabaseClient(join(directory, backupName));
    clients.push(backup);
    expect(backup.database.prepare('SELECT value FROM retained_data').get()).toEqual({ value: 'synthetic' });
    expect(backup.database.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pending_change'"
    ).get()).toBeUndefined();
    expect(client.database.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pending_change'"
    ).get()).toEqual({ name: 'pending_change' });
  });

  it('uses the group/status index in the destination-ordering subquery', () => {
    const { client } = createDatabase();
    const index = client.database.prepare("PRAGMA index_list('delivery_jobs')")
      .all() as Array<{ name: string }>;
    expect(index.some(item => item.name === 'idx_delivery_jobs_group_status')).toBe(true);
    expect(client.database.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'group_config'"
    ).get()).toEqual({ name: 'group_config' });

    const plan = client.database.prepare(`
      EXPLAIN QUERY PLAN
      SELECT candidate.id
      FROM delivery_jobs AS candidate
      WHERE candidate.status IN ('pending', 'retry_wait')
        AND candidate.next_attempt_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        AND NOT EXISTS (
          SELECT 1
          FROM delivery_jobs AS earlier
          WHERE earlier.target_group_jid = candidate.target_group_jid
            AND earlier.status IN ('pending', 'sending', 'retry_wait')
            AND (
              earlier.source_timestamp_ms < candidate.source_timestamp_ms
              OR (
                earlier.source_timestamp_ms = candidate.source_timestamp_ms
                AND earlier.announcement_seq < candidate.announcement_seq
              )
              OR (
                earlier.source_timestamp_ms = candidate.source_timestamp_ms
                AND earlier.announcement_seq = candidate.announcement_seq
                AND earlier.language_order < candidate.language_order
              )
            )
        )
      ORDER BY candidate.source_timestamp_ms ASC, candidate.announcement_seq ASC,
        candidate.language_order ASC LIMIT 1
    `).all() as Array<{ detail: string }>;

    expect(plan.some(step => step.detail.includes('idx_delivery_jobs_group_status'))).toBe(true);
  });

  it('prunes only aged terminal records and preserves media referenced by retained work', async () => {
    const { client, directory } = createDatabase();
    const mediaDirectory = join(directory, 'media');
    mkdirSync(mediaDirectory);
    const activeMediaPath = join(mediaDirectory, 'active.jpg');
    const orphanMediaPath = join(mediaDirectory, 'orphan.jpg');
    writeFileSync(activeMediaPath, 'active media');
    writeFileSync(orphanMediaPath, 'orphan media');
    const oldTime = new Date('2000-01-01T00:00:00.000Z');
    utimesSync(activeMediaPath, oldTime, oldTime);
    utimesSync(orphanMediaPath, oldTime, oldTime);

    const sources = new SourceMessageRepository(client);
    const announcements = new AnnouncementRepository(client);
    const jobs = new DeliveryJobRepository(client);
    const translations = new TranslationRepository(client);
    const attempts = new DeliveryAttemptRepository(client);
    const activeStatuses: AnnouncementInput['status'][] = [
      'processing', 'queued', 'held_validation_failed', 'partial_failure'
    ];

    const completedSource = sources.insert(source('completed-source'));
    const completed = announcements.createWithSources(
      announcement('completed-old', completedSource.id, 'completed'),
      [{ sourceMessageId: completedSource.id, role: 'primary' }]
    );
    translations.insert({
      id: 'completed-translation',
      announcementId: completed.id,
      languageCode: 'ms',
      content: 'Synthetic translation',
      validationStatus: 'passed'
    });
    const completedJob = jobs.insert({
      id: 'completed-job',
      announcementId: completed.id,
      announcementSeq: completed.announcementSeq,
      sourceTimestampMs: completed.sourceTimestampMs,
      languageCode: 'ms',
      languageOrder: 1,
      targetGroupJid: '120000000002@g.us',
      payloadType: 'TEXT',
      idempotencyKey: 'completed-idempotency'
    });
    attempts.start({ id: 'completed-attempt', deliveryJobId: completedJob.id, attemptNumber: 1 });
    client.prepare('UPDATE announcements SET created_at = ? WHERE id = ?')
      .run('2000-01-01T00:00:00.000Z', completed.id);
    client.prepare('UPDATE source_messages SET ingested_at = ? WHERE id = ?')
      .run('2000-01-01T00:00:00.000Z', completedSource.id);

    const ignoredSource = sources.insert(source('ignored-source'));
    announcements.createWithSources(
      announcement('ignored-old', ignoredSource.id, 'ignored'),
      [{ sourceMessageId: ignoredSource.id, role: 'primary' }]
    );
    client.prepare('UPDATE announcements SET created_at = ? WHERE id = ?')
      .run('2000-01-01T00:00:00.000Z', 'ignored-old');
    client.prepare('UPDATE source_messages SET ingested_at = ? WHERE id = ?')
      .run('2000-01-01T00:00:00.000Z', ignoredSource.id);

    for (const status of activeStatuses) {
      const sourceId = `retained-${status}-source`;
      const mediaPath = status === 'queued' ? activeMediaPath : null;
      const persistedSource = sources.insert(source(sourceId, mediaPath));
      const id = `retained-${status}`;
      const created = announcements.createWithSources(
        announcement(id, persistedSource.id, status, mediaPath),
        [{ sourceMessageId: persistedSource.id, role: 'primary' }]
      );
      if (mediaPath) {
        jobs.insert({
          id: 'retained-active-job',
          announcementId: created.id,
          announcementSeq: created.announcementSeq,
          sourceTimestampMs: created.sourceTimestampMs,
          languageCode: 'ms',
          languageOrder: 1,
          targetGroupJid: '120000000003@g.us',
          payloadType: 'IMAGE_ONLY',
          mediaLocalPath: mediaPath,
          mediaMimeType: 'image/jpeg',
          idempotencyKey: 'retained-active-idempotency'
        });
      }
      client.prepare('UPDATE announcements SET created_at = ? WHERE id = ?')
        .run('2000-01-01T00:00:00.000Z', created.id);
    }

    const insertOldEvent = client.prepare(`
      INSERT INTO event_logs (event_type, level, details_json, created_at)
      VALUES ('OLD_EVENT', 'INFO', '{}', '2000-01-01T00:00:00.000Z')
    `);
    client.transaction(() => {
      for (let index = 0; index < 1_000; index += 1) insertOldEvent.run();
    });
    client.prepare(`
      INSERT INTO event_logs (event_type, level, details_json, created_at)
      VALUES ('RECENT_EVENT', 'INFO', '{}', ?)
    `).run(new Date().toISOString());

    const health = new HealthMonitor(
      client,
      new MockWhatsAppAdapter(),
      jobs,
      sources,
      { MEDIA_STORAGE_DIR: mediaDirectory, DATA_RETENTION_DAYS: 14 }
    );
    const result = await health.runRetention();

    expect(result).toMatchObject({
      deletedMediaFiles: 1,
      prunedEventRows: 1_000,
      prunedAnnouncementRows: 2,
      prunedSourceRows: 2
    });
    expect(client.database.prepare(
      'SELECT COUNT(*) AS count FROM delivery_jobs WHERE id = ?'
    ).get('completed-job')).toEqual({ count: 0 });
    expect(client.database.prepare(
      'SELECT COUNT(*) AS count FROM translations WHERE id = ?'
    ).get('completed-translation')).toEqual({ count: 0 });
    expect(client.database.prepare(
      'SELECT COUNT(*) AS count FROM delivery_attempts WHERE id = ?'
    ).get('completed-attempt')).toEqual({ count: 0 });
    expect((client.database.prepare(
      'SELECT status FROM announcements WHERE id LIKE ? ORDER BY id'
    ).all('retained-%') as Array<{ status: string }>).map(row => row.status).sort())
      .toEqual([...activeStatuses].sort());
    expect(readdirSync(mediaDirectory)).toContain('active.jpg');
    expect(readdirSync(mediaDirectory)).not.toContain('orphan.jpg');
    expect(client.database.prepare(
      "SELECT COUNT(*) AS count FROM event_logs WHERE event_type = 'RECENT_EVENT'"
    ).get()).toEqual({ count: 1 });
    expect(client.database.prepare(
      "SELECT COUNT(*) AS count FROM event_logs WHERE event_type = 'OLD_EVENT'"
    ).get()).toEqual({ count: 0 });
  });
});
