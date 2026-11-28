import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DatabaseClient } from '../../src/database/client.js';
import { MigrationRunner } from '../../src/database/migrator.js';
import { AnnouncementRepository } from '../../src/database/repositories/announcement.repo.js';
import { DeliveryAttemptRepository } from '../../src/database/repositories/delivery-attempt.repo.js';
import { DeliveryJobRepository } from '../../src/database/repositories/delivery-job.repo.js';
import { EventLogRepository } from '../../src/database/repositories/event-log.repo.js';
import { SourceMessageRepository } from '../../src/database/repositories/source-message.repo.js';
import { TranslationRepository } from '../../src/database/repositories/translation.repo.js';
import { DeliveryDispatcher, type DispatcherOptions } from '../../src/delivery/dispatcher.js';
import { DeliveryAttemptTracker } from '../../src/delivery/attempt-tracker.js';
import { DeliveryEventLogger } from '../../src/delivery/event-logger.js';
import { AnnouncementReconciler } from '../../src/delivery/reconciler.js';
import { DeliveryQueue } from '../../src/delivery/queue.js';
import { MessageRouter } from '../../src/routing/message-router.js';
import { MockWhatsAppAdapter } from '../../src/whatsapp/mock-adapter.js';
import { PipelineTracer } from '../../src/observability/telemetry.js';
import { RetryPolicy } from '../../src/delivery/retry-policy.js';
import {
  WhatsAppAmbiguousOutcomeError,
  WhatsAppTransientError
} from '../../src/whatsapp/errors.js';
import { DeliveryRecoveryScheduler } from '../../src/delivery/recovery-scheduler.js';
import type { AnnouncementInput, SourceMessageInput } from '../../src/shared/types.js';
import { executeUncertainCommand, parseUncertainCommand } from '../../scripts/uncertain-deliveries.js';

const destinations = {
  ms: '120000000002@g.us',
  en: '120000000003@g.us',
  'zh-CN': '120000000004@g.us',
  ta: '120000000005@g.us'
} as const;

describe('Phase 5 delivery queue and dispatcher', () => {
  const resources: Array<{ client: DatabaseClient; directory: string }> = [];

  afterEach(() => {
    for (const resource of resources.splice(0)) {
      resource.client.close();
      rmSync(resource.directory, { recursive: true, force: true });
    }
  });

  function createHarness(options: {
    faultModesByTarget?: Readonly<Record<string, 'TRANSIENT_ERROR' | 'AMBIGUOUS_TIMEOUT'>>;
    latencyMs?: number;
    onAnnouncementTerminal?: (announcementId: string) => void;
  } = {}) {
    const directory = mkdtempSync(join(tmpdir(), 'suaraputra-phase5-'));
    const client = new DatabaseClient(join(directory, 'test.sqlite'));
    new MigrationRunner(client).migrate();
    resources.push({ client, directory });
    const announcements = new AnnouncementRepository(client);
    const jobs = new DeliveryJobRepository(client);
    const eventLogger = new DeliveryEventLogger(new EventLogRepository(client));
    const reconciler = new AnnouncementReconciler(
      jobs,
      announcements,
      eventLogger,
      options.onAnnouncementTerminal
    );
    const attemptTracker = new DeliveryAttemptTracker(
      client,
      new DeliveryAttemptRepository(client),
      jobs,
      eventLogger,
      reconciler
    );
    const queue = new DeliveryQueue(
      client,
      announcements,
      new TranslationRepository(client),
      jobs,
      destinations,
      { eventLogger, attemptTracker }
    );
    const adapter = new MockWhatsAppAdapter({
      faultModesByTarget: options.faultModesByTarget,
      latencyMs: options.latencyMs,
      botJid: '60100000000@s.whatsapp.net'
    });
    return { client, directory, queue, adapter, eventLogger, attemptTracker, reconciler };
  }

  function source(id: string, timestampMs: number): SourceMessageInput {
    return {
      id,
      chatJid: '120000000001@g.us',
      messageId: id,
      senderJid: '60100000001@s.whatsapp.net',
      timestampMs,
      messageKind: 'TEXT',
      textContent: `Synthetic ${id}`,
      contentHash: `hash-${id}`,
      rawPayloadJson: '{}'
    };
  }

  function announcement(
    id: string,
    sourceId: string,
    timestampMs: number,
    payloadType: 'TEXT' | 'IMAGE_CAPTION' | 'IMAGE_ONLY' = 'TEXT'
  ): AnnouncementInput {
    return {
      id,
      primarySourceMessageId: sourceId,
      sourceTimestampMs: timestampMs,
      classification: 'announcement',
      evaluationScore: 8,
      status: 'processing',
      payloadType
    };
  }

  function persist(harness: ReturnType<typeof createHarness>, value: AnnouncementInput, media?: string) {
    const sources = new SourceMessageRepository(harness.client);
    sources.insert(source(value.primarySourceMessageId, value.sourceTimestampMs));
    return harness.queue.persistAnnouncement({
      announcement: value,
      sources: [{ sourceMessageId: value.primarySourceMessageId, role: 'primary' }],
      translations: value.payloadType === 'IMAGE_ONLY' ? [] : (['ms', 'en', 'zh-CN', 'ta'] as const).map((languageCode, index) => ({
        id: `${value.id}-${index}`,
        languageCode,
        content: `Translation ${value.id} ${languageCode}`,
        validationStatus: 'passed' as const
      })),
      mediaLocalPath: media ?? null,
      mediaMimeType: media ? 'image/jpeg' : null
    });
  }

  function createDispatcher(
    harness: ReturnType<typeof createHarness>,
    options: Partial<Omit<DispatcherOptions, 'queue' | 'attemptTracker' | 'eventLogger'>> = {}
  ): DeliveryDispatcher {
    return new DeliveryDispatcher({
      ...options,
      adapter: options.adapter ?? harness.adapter,
      queue: harness.queue,
      attemptTracker: harness.attemptTracker,
      eventLogger: harness.eventLogger
    });
  }

  it('dispatches chronological announcements and language order', async () => {
    const harness = createHarness();
    persist(harness, announcement('later', 'source-later', 2000));
    persist(harness, announcement('first', 'source-first', 1000));

    await createDispatcher(harness, { pacingMs: 0 }).dispatchUntilIdle();

    expect(harness.adapter.getSentMessages().map((message) => `${message.targetGroupJid}:${message.payload.type}`)).toEqual([
      '120000000002@g.us:TEXT', '120000000003@g.us:TEXT', '120000000004@g.us:TEXT', '120000000005@g.us:TEXT',
      '120000000002@g.us:TEXT', '120000000003@g.us:TEXT', '120000000004@g.us:TEXT', '120000000005@g.us:TEXT'
    ]);
  });

  it('blocks a later job for the same destination behind active earlier work', () => {
    const harness = createHarness();
    persist(harness, announcement('first-fifo', 'source-first-fifo', 1000));
    persist(harness, announcement('second-fifo', 'source-second-fifo', 2000));
    harness.client.database.prepare(`
      UPDATE delivery_jobs
      SET target_group_jid = ?
      WHERE announcement_id IN ('first-fifo', 'second-fifo') AND language_code = 'ms'
    `).run('shared-target@g.us');
    harness.client.database.prepare(`
      UPDATE delivery_jobs SET status = 'sent'
      WHERE language_code <> 'ms'
    `).run();

    expect(harness.queue.claimNext('fifo-worker')?.announcementId).toBe('first-fifo');
    expect(harness.queue.claimNext('fifo-worker')).toBeNull();
  });

  it('allows another destination to progress while one destination is blocked', () => {
    const harness = createHarness();
    persist(harness, announcement('first-independent', 'source-first-independent', 1000));
    persist(harness, announcement('second-independent', 'source-second-independent', 2000));
    harness.client.database.prepare(`
      UPDATE delivery_jobs
      SET target_group_jid = ?
      WHERE announcement_id IN ('first-independent', 'second-independent') AND language_code = 'ms'
    `).run('shared-target@g.us');
    harness.client.database.prepare(`
      UPDATE delivery_jobs
      SET status = 'retry_wait', next_attempt_at = '2999-01-01T00:00:00.000Z'
      WHERE announcement_id = 'first-independent' AND language_code = 'ms'
    `).run();

    const claimed = harness.queue.claimNext('fifo-worker');
    expect(claimed?.targetGroupJid).not.toBe('shared-target@g.us');
    expect(claimed?.announcementId).toBe('first-independent');
    expect(claimed?.languageCode).toBe('en');
  });

  it('keeps a same-destination retry in backoff ahead of later work', () => {
    const harness = createHarness();
    persist(harness, announcement('first-retry-order', 'source-first-retry-order', 1000));
    persist(harness, announcement('second-retry-order', 'source-second-retry-order', 2000));
    harness.client.database.prepare(`
      UPDATE delivery_jobs
      SET target_group_jid = ?
      WHERE announcement_id IN ('first-retry-order', 'second-retry-order') AND language_code = 'ms'
    `).run('shared-retry-target@g.us');
    harness.client.database.prepare(`
      UPDATE delivery_jobs SET status = 'sent'
      WHERE language_code <> 'ms'
    `).run();
    harness.client.database.prepare(`
      UPDATE delivery_jobs
      SET status = 'retry_wait', next_attempt_at = '2999-01-01T00:00:00.000Z'
      WHERE announcement_id = 'first-retry-order' AND language_code = 'ms'
    `).run();

    expect(harness.queue.claimNext('fifo-worker')).toBeNull();

    harness.client.database.prepare(`
      UPDATE delivery_jobs
      SET status = 'failed_permanent'
      WHERE announcement_id = 'first-retry-order' AND language_code = 'ms'
    `).run();
    expect(harness.queue.claimNext('fifo-worker')?.announcementId).toBe('second-retry-order');
  });

  it('does not let terminal or uncertain jobs block later work for the same destination', () => {
    const harness = createHarness();
    persist(harness, announcement('first-terminal', 'source-first-terminal', 1000));
    persist(harness, announcement('second-terminal', 'source-second-terminal', 2000));
    harness.client.database.prepare(`
      UPDATE delivery_jobs
      SET target_group_jid = ?
      WHERE announcement_id IN ('first-terminal', 'second-terminal') AND language_code = 'ms'
    `).run('shared-target@g.us');
    harness.client.database.prepare(`
      UPDATE delivery_jobs SET status = 'sent'
      WHERE announcement_id = 'first-terminal'
    `).run();
    expect(harness.queue.claimNext('fifo-worker')?.announcementId).toBe('second-terminal');

    const third = announcement('third-uncertain', 'source-third-uncertain', 3000);
    const fourth = announcement('fourth-uncertain', 'source-fourth-uncertain', 4000);
    persist(harness, third);
    persist(harness, fourth);
    harness.client.database.prepare(`
      UPDATE delivery_jobs
      SET target_group_jid = ?
      WHERE announcement_id IN ('third-uncertain', 'fourth-uncertain') AND language_code = 'ms'
    `).run('uncertain-target@g.us');
    harness.client.database.prepare(`
      UPDATE delivery_jobs SET status = 'uncertain', lease_owner = NULL, lease_expires_at = NULL
      WHERE announcement_id = 'third-uncertain'
    `).run();
    harness.client.database.prepare(`
      UPDATE delivery_jobs SET status = 'sent'
      WHERE announcement_id = 'second-terminal'
    `).run();
    expect(harness.queue.claimNext('fifo-worker')?.announcementId).toBe('fourth-uncertain');
  });

  it('reads image media once and releases the cache after the fourth send', async () => {
    const harness = createHarness();
    const mediaPath = join(harness.directory, 'image.jpg');
    writeFileSync(mediaPath, Buffer.from('synthetic image'));
    const readMedia = vi.fn(async (path: string) => Buffer.from(await import('node:fs/promises').then(fs => fs.readFile(path))));
    persist(harness, announcement('image', 'source-image', 1000, 'IMAGE_ONLY'), mediaPath);
    const dispatcher = createDispatcher(harness, { pacingMs: 0, readMedia });

    await dispatcher.dispatchUntilIdle();

    expect(readMedia).toHaveBeenCalledTimes(1);
    expect(dispatcher['mediaCache'].size).toBe(0);
    expect(harness.adapter.getSentMessages()).toHaveLength(4);
  });

  it('reconstructs image captions and preserves the translated caption', async () => {
    const harness = createHarness();
    const mediaPath = join(harness.directory, 'caption.jpg');
    writeFileSync(mediaPath, Buffer.from('synthetic caption image'));
    persist(harness, announcement('caption', 'source-caption', 1000, 'IMAGE_CAPTION'), mediaPath);

    await createDispatcher(harness, { pacingMs: 0 }).dispatchOnce();

    expect(harness.adapter.getSentMessages()[0]?.payload).toMatchObject({
      type: 'IMAGE',
      caption: 'Translation caption ms'
    });
  });

  it('sends an image with an empty persisted caption without a caption field', async () => {
    const harness = createHarness();
    const mediaPath = join(harness.directory, 'empty-caption.jpg');
    writeFileSync(mediaPath, Buffer.from('synthetic image without a caption'));
    persist(harness, announcement('empty-caption', 'source-empty-caption', 1000, 'IMAGE_CAPTION'), mediaPath);
    harness.client.database.prepare(`
      UPDATE delivery_jobs SET text_content = ''
      WHERE announcement_id = 'empty-caption' AND language_code = 'ms'
    `).run();

    await createDispatcher(harness, { pacingMs: 0 }).dispatchOnce();

    expect(harness.adapter.getSentMessages()[0]?.payload).toEqual({
      type: 'IMAGE',
      imageBuffer: Buffer.from('synthetic image without a caption'),
      mimeType: 'image/jpeg'
    });
  });

  it('marks announcements completed or partially failed after all jobs are terminal', async () => {
    const complete = createHarness();
    persist(complete, announcement('complete', 'source-complete', 1000));
    const completeDispatcher = createDispatcher(complete, { pacingMs: 0 });
    await completeDispatcher.dispatchUntilIdle();
    expect(complete.client.database.prepare(
      'SELECT status FROM announcements WHERE id = ?'
    ).get('complete')).toEqual({ status: 'completed' });

    const partial = createHarness();
    persist(partial, announcement('partial', 'source-partial', 1000));
    partial.client.database.prepare(
      "UPDATE delivery_jobs SET status = 'failed_permanent' WHERE announcement_id = ? AND language_code = 'ms'"
    ).run('partial');
    const partialDispatcher = createDispatcher(partial, { pacingMs: 0 });
    await partialDispatcher.dispatchUntilIdle();
    expect(partial.client.database.prepare(
      'SELECT status FROM announcements WHERE id = ?'
    ).get('partial')).toEqual({ status: 'partial_failure' });
  });

  it('reconciles terminal state without assuming four delivery jobs and clears its tracer', () => {
    const terminalAnnouncements: string[] = [];
    const harness = createHarness({
      onAnnouncementTerminal: (announcementId) => terminalAnnouncements.push(announcementId)
    });
    persist(harness, announcement('single-destination', 'source-single-destination', 1000));
    harness.client.database.prepare(
      "DELETE FROM delivery_jobs WHERE announcement_id = ? AND language_code != 'ms'"
    ).run('single-destination');
    const job = harness.queue.claimNext('single-destination-worker');
    if (!job) throw new Error('Expected the remaining delivery job to be claimable');
    harness.queue.markSent(job.id, 'outgoing-single-destination');
    harness.reconciler.reconcileAnnouncementStatus(job.id);

    expect(harness.client.database.prepare(
      'SELECT status FROM announcements WHERE id = ?'
    ).get('single-destination')).toEqual({ status: 'completed' });
    expect(terminalAnnouncements).toEqual(['single-destination']);
  });

  it('keeps queued work untouched when the delivery kill switch is active', async () => {
    const harness = createHarness();
    persist(harness, announcement('paused', 'source-paused', 1000));
    const dispatcher = createDispatcher(harness, {
      pacingMs: 0,
      killSwitch: true
    });

    expect(await dispatcher.dispatchOnce()).toBe('paused');
    expect(harness.adapter.getSentMessages()).toHaveLength(0);
    expect(harness.client.database.prepare(`
      SELECT COUNT(*) AS count FROM delivery_jobs WHERE status = 'pending'
    `).get()).toEqual({ count: 4 });
  });

  it('retries only the transiently failed language destination', async () => {
    const harness = createHarness({ faultModesByTarget: { [destinations.ta]: 'TRANSIENT_ERROR' } });
    persist(harness, announcement('retry', 'source-retry', 1000));
    const dispatcher = createDispatcher(harness, { pacingMs: 0 });

    await dispatcher.dispatchUntilIdle();
    expect(harness.client.database.prepare("SELECT status FROM delivery_jobs WHERE language_code = 'ta'").get())
      .toEqual({ status: 'retry_wait' });
    expect(harness.adapter.getSentMessages()).toHaveLength(3);

    harness.client.database.prepare("UPDATE delivery_jobs SET next_attempt_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE language_code = 'ta'").run();
    const faultless = new MockWhatsAppAdapter();
    const retryDispatcher = createDispatcher(harness, { adapter: faultless, pacingMs: 0 });
    await retryDispatcher.dispatchUntilIdle();
    expect(faultless.getSentMessages()).toHaveLength(1);
    expect(harness.client.database.prepare("SELECT status FROM delivery_jobs WHERE language_code = 'ta'").get())
      .toEqual({ status: 'sent' });
  });

  it('uses deterministic 0-3 second jitter within the approved backoff bounds', () => {
    const policy = new RetryPolicy({ random: () => 0 });
    expect(policy.decide({ attempts: 1, maxAttempts: 5 }, new WhatsAppTransientError('temporary')).backoffMs)
      .toBe(5000);
    expect(new RetryPolicy({ random: () => 0.999999 }).decide(
      { attempts: 1, maxAttempts: 5 }, new WhatsAppTransientError('temporary')
    ).backoffMs).toBe(7999);
    expect(new RetryPolicy({ random: () => 0 }).decide(
      { attempts: 2, maxAttempts: 5 }, new WhatsAppTransientError('temporary')
    ).backoffMs).toBe(10000);
    expect(new RetryPolicy({ random: () => 0.999999 }).decide(
      { attempts: 3, maxAttempts: 5 }, new WhatsAppTransientError('temporary')
    ).backoffMs).toBe(22999);
    expect(new RetryPolicy({ random: () => 0 }).decide(
      { attempts: 4, maxAttempts: 5 }, new WhatsAppTransientError('temporary')
    ).backoffMs).toBe(40000);
  });

  it('holds ambiguous send outcomes without scheduling an automatic retry', () => {
    const decision = new RetryPolicy().decide(
      { attempts: 1, maxAttempts: 5 },
      new WhatsAppAmbiguousOutcomeError('WhatsApp send resolved without an outgoing message ID')
    );

    expect(decision).toMatchObject({
      status: 'uncertain',
      code: 'AMBIGUOUS_SEND_OUTCOME'
    });
    expect(decision).not.toHaveProperty('nextAttemptAt');
  });

  it('records safe retry decision logs for retryable and terminal outcomes', async () => {
    const harness = createHarness({ faultModesByTarget: { [destinations.ta]: 'TRANSIENT_ERROR' } });
    persist(harness, announcement('retry-log', 'source-retry-log', 1000));
    await createDispatcher(harness, { pacingMs: 0 }).dispatchUntilIdle();

    const event = harness.client.database.prepare(`
      SELECT event_type, details_json
      FROM event_logs
      WHERE event_type = 'DELIVERY_RETRY_DECISION'
      ORDER BY id DESC LIMIT 1
    `).get() as { event_type: string; details_json: string };
    expect(event.event_type).toBe('DELIVERY_RETRY_DECISION');
    expect(JSON.parse(event.details_json)).toMatchObject({
      attemptNumber: 1,
      maxAttempts: 5,
      decision: 'retry_wait',
      errorCode: 'TRANSIENT_SEND_FAILURE',
      backoffMs: expect.any(Number)
    });
    expect(JSON.parse(event.details_json)).not.toHaveProperty('message');
  });

  it('requeues permanent failures while preserving a monotonic attempt history', () => {
    const harness = createHarness();
    persist(harness, announcement('requeue-history', 'source-requeue-history', 1000));
    const pendingJob = harness.client.database.prepare(`
      SELECT id FROM delivery_jobs
      WHERE announcement_id = 'requeue-history' AND language_code = 'en'
    `).get() as { id: string };
    expect(() => harness.queue.requeue(pendingJob.id)).toThrow('not failed_permanent');
    expect(() => harness.queue.listFailedJobs(0)).toThrow(RangeError);

    for (const expectedHistoryNumber of [1, 2, 3]) {
      const job = harness.queue.claimNext(`requeue-worker-${expectedHistoryNumber}`);
      if (!job) throw new Error('Expected the failed delivery job to be claimable');
      const attempt = harness.attemptTracker.startAttempt(job.id);
      expect(attempt.attemptNumber).toBe(expectedHistoryNumber);
      harness.attemptTracker.markAttemptFailedAndJobFailure(
        attempt.id,
        job.id,
        'failed_permanent',
        'permanent',
        'PERMANENT_SEND_FAILURE',
        'Synthetic permanent failure'
      );

      const failedJobs = harness.queue.listFailedJobs(10);
      expect(failedJobs).toHaveLength(1);
      expect(failedJobs[0]).toMatchObject({
        id: job.id,
        attempts: 1,
        lastErrorCode: 'PERMANENT_SEND_FAILURE',
        failedPermanentlyAt: expect.stringMatching(/T/)
      });
      expect(failedJobs[0]).not.toHaveProperty('targetGroupJid');
      expect(failedJobs[0]).not.toHaveProperty('lastErrorMessage');

      if (expectedHistoryNumber < 3) {
        expect(() => harness.queue.requeue('pending-job-does-not-exist')).toThrow('Delivery job not found');
        expect(harness.queue.requeue(job.id)).toMatchObject({
          id: job.id,
          status: 'pending',
          attempts: 0,
          lastErrorCode: null,
          lastErrorMessage: null
        });
        expect(harness.queue.listFailedJobs(10)).toHaveLength(0);
        expect(harness.client.database.prepare(
          "SELECT status FROM announcements WHERE id = 'requeue-history'"
        ).get()).toEqual({ status: 'queued' });
      }
    }

    expect(harness.client.database.prepare(`
      SELECT attempt_number, status
      FROM delivery_attempts
      WHERE delivery_job_id = (SELECT id FROM delivery_jobs WHERE announcement_id = 'requeue-history' AND language_code = 'ms')
      ORDER BY attempt_number
    `).all()).toEqual([
      { attempt_number: 1, status: 'failed' },
      { attempt_number: 2, status: 'failed' },
      { attempt_number: 3, status: 'failed' }
    ]);
  });

  it('holds ambiguous sends as uncertain and recovers expired leases as uncertain', async () => {
    const harness = createHarness({ faultModesByTarget: { [destinations.ms]: 'AMBIGUOUS_TIMEOUT' } });
    persist(harness, announcement('uncertain', 'source-uncertain', 1000));
    const dispatcher = createDispatcher(harness, { pacingMs: 0 });
    await dispatcher.dispatchOnce();
    const uncertainJob = harness.client.database.prepare(`
      SELECT id, status FROM delivery_jobs WHERE language_code = 'ms' LIMIT 1
    `).get() as { id: string; status: string };
    expect(uncertainJob.status).toBe('uncertain');
    expect(() => harness.queue.requeue(uncertainJob.id)).toThrow('not failed_permanent');
    expect(await dispatcher.dispatchOnce()).toBe('sent');

    persist(harness, announcement('crashed', 'source-crashed', 2000));
    const crashedJobs = harness.client.database.prepare(
      "SELECT id FROM delivery_jobs WHERE announcement_id = 'crashed'"
    ).all() as Array<{ id: string }>;
    for (const job of crashedJobs) {
      harness.attemptTracker.startAttempt(job.id);
    }
    harness.client.database.prepare("UPDATE delivery_jobs SET status = 'sending', lease_expires_at = '2000-01-01T00:00:00.000Z' WHERE announcement_id = 'crashed'").run();
    expect(harness.queue.recoverOrphanedJobs()).toBe(4);
    expect(harness.client.database.prepare("SELECT COUNT(*) AS count FROM delivery_jobs WHERE status = 'uncertain' AND announcement_id = 'crashed'").get())
      .toEqual({ count: 4 });
    expect(harness.client.database.prepare(`
      SELECT COUNT(*) AS count
      FROM delivery_attempts
      WHERE status = 'started'
        AND delivery_job_id IN (
          SELECT id FROM delivery_jobs WHERE announcement_id = 'crashed'
        )
    `).get()).toEqual({ count: 0 });
    expect(harness.client.database.prepare(`
      SELECT COUNT(*) AS count
      FROM delivery_attempts
      WHERE status = 'uncertain'
        AND failure_kind = 'ambiguous'
        AND error_code = 'LEASE_EXPIRED_CRASH'
        AND delivery_job_id IN (
          SELECT id FROM delivery_jobs WHERE announcement_id = 'crashed'
        )
    `).get()).toEqual({ count: 4 });
  });

  it('does not retry a send that resolved without an outgoing message ID', async () => {
    const harness = createHarness();
    persist(harness, announcement('missing-outgoing-id', 'source-missing-outgoing-id', 1000));
    harness.client.database.prepare(
      "UPDATE delivery_jobs SET status = 'sent' WHERE language_code <> 'ms'"
    ).run();
    const sendMessage = vi.spyOn(harness.adapter, 'sendMessage').mockRejectedValue(
      new WhatsAppAmbiguousOutcomeError('WhatsApp send resolved without an outgoing message ID')
    );
    const dispatcher = createDispatcher(harness, { pacingMs: 0 });

    expect(await dispatcher.dispatchOnce()).toBe('uncertain');
    const job = harness.client.database.prepare(`
      SELECT id, status, attempts FROM delivery_jobs
      WHERE announcement_id = 'missing-outgoing-id' AND language_code = 'ms'
    `).get() as { id: string; status: string; attempts: number };
    expect(job).toMatchObject({ status: 'uncertain', attempts: 1 });
    expect(harness.client.database.prepare(`
      SELECT status, failure_kind, error_code
      FROM delivery_attempts WHERE delivery_job_id = ?
    `).get(job.id)).toEqual({
      status: 'uncertain',
      failure_kind: 'ambiguous',
      error_code: 'AMBIGUOUS_SEND_OUTCOME'
    });
    expect(await dispatcher.dispatchOnce()).toBe('idle');
    expect(sendMessage).toHaveBeenCalledOnce();
  });

  it('lists uncertain jobs and resolves only verified outcomes with an operator audit', () => {
    const harness = createHarness();
    persist(harness, announcement('manual-resolution', 'source-manual-resolution', 1000));

    const sentJob = harness.queue.claimNext('resolution-worker');
    if (!sentJob) throw new Error('Expected a delivery job to claim');
    const sentAttempt = harness.attemptTracker.startAttempt(sentJob.id);
    harness.attemptTracker.markAttemptUncertain(
      sentAttempt.id,
      sentJob.id,
      'AMBIGUOUS_TIMEOUT',
      'Synthetic ambiguous outcome'
    );
    harness.queue.markFailure(sentJob.id, 'uncertain', 'AMBIGUOUS_TIMEOUT', 'Synthetic ambiguous outcome');
    expect(harness.queue.listUncertainJobs(1)).toMatchObject([{
      id: sentJob.id,
      announcementId: 'manual-resolution',
      languageCode: 'ms',
      targetGroupJid: destinations.ms,
      lastErrorCode: 'AMBIGUOUS_TIMEOUT'
    }]);
    expect(() => Reflect.apply(harness.queue.resolveUncertain, harness.queue, [{
      jobId: sentJob.id,
      actualStatus: 'pending'
    }])).toThrow(/resolve only to sent or failed_permanent/);
    const resolvedSent = harness.queue.resolveUncertain({
      jobId: sentJob.id,
      actualStatus: 'sent',
      operatorId: 'qa-operator',
      evidenceReference: 'case-2026-001',
      outgoingMessageId: 'outgoing-message-1'
    });
    expect(resolvedSent.status).toBe('sent');
    expect(resolvedSent.sentAt).not.toBeNull();
    expect(resolvedSent.outgoingMessageId).toBe('outgoing-message-1');
    expect(harness.client.database.prepare(`
      SELECT status, outgoing_message_id
      FROM delivery_attempts WHERE id = ?
    `).get(sentAttempt.id)).toEqual({ status: 'sent', outgoing_message_id: 'outgoing-message-1' });

    expect(() => harness.queue.resolveUncertain({
      jobId: sentJob.id,
      actualStatus: 'sent',
      operatorId: 'qa-operator',
      evidenceReference: 'case-2026-001'
    })).toThrow(/not uncertain/);

    const failedJob = harness.queue.claimNext('resolution-worker');
    if (!failedJob) throw new Error('Expected another delivery job to claim');
    const failedAttempt = harness.attemptTracker.startAttempt(failedJob.id);
    harness.attemptTracker.markAttemptUncertain(
      failedAttempt.id,
      failedJob.id,
      'AMBIGUOUS_TIMEOUT',
      'Synthetic ambiguous outcome'
    );
    harness.queue.markFailure(failedJob.id, 'uncertain', 'AMBIGUOUS_TIMEOUT', 'Synthetic ambiguous outcome');
    const resolvedFailed = harness.queue.resolveUncertain({
      jobId: failedJob.id,
      actualStatus: 'failed_permanent',
      operatorId: 'qa-operator',
      evidenceReference: 'case-2026-002'
    });
    expect(resolvedFailed.status).toBe('failed_permanent');
    expect(resolvedFailed.lastErrorCode).toBe('MANUAL_VERIFIED_NON_DELIVERY');
    expect(harness.client.database.prepare(`
      SELECT status, failure_kind, error_code
      FROM delivery_attempts WHERE id = ?
    `).get(failedAttempt.id)).toEqual({
      status: 'failed',
      failure_kind: 'permanent',
      error_code: 'MANUAL_VERIFIED_NON_DELIVERY'
    });

    const events = harness.client.database.prepare(`
      SELECT details_json FROM event_logs
      WHERE event_type = 'DELIVERY_JOB_STATE_CHANGED'
        AND related_entity_id IN (?, ?)
      ORDER BY id
    `).all(sentJob.id, failedJob.id) as Array<{ details_json: string }>;
    expect(events.map(event => JSON.parse(event.details_json))).toContainEqual(
      {
        from: 'uncertain',
        to: 'sent',
        resolution: 'manual',
        resolutionReason: 'delivery_verified',
        operatorId: 'qa-operator',
        evidenceReference: 'case-2026-001',
        outgoingMessageId: 'outgoing-message-1'
      }
    );
    expect(events.map(event => JSON.parse(event.details_json))).toContainEqual(
      {
        from: 'uncertain',
        to: 'failed_permanent',
        resolution: 'manual',
        resolutionReason: 'non_delivery_verified',
        operatorId: 'qa-operator',
        evidenceReference: 'case-2026-002'
      }
    );
  });

  it('rolls back uncertain-state resolution when its event cannot be recorded', () => {
    const harness = createHarness();
    persist(harness, announcement('resolution-rollback', 'source-resolution-rollback', 1000));
    const job = harness.queue.claimNext('resolution-worker');
    if (!job) throw new Error('Expected a delivery job to claim');
    harness.queue.markFailure(job.id, 'uncertain', 'AMBIGUOUS_TIMEOUT', 'Synthetic ambiguous outcome');
    const eventSpy = vi.spyOn(harness.eventLogger, 'logJobStateChanged').mockImplementation(() => {
      throw new Error('Synthetic event persistence failure');
    });

    expect(() => harness.queue.resolveUncertain({
      jobId: job.id,
      actualStatus: 'sent',
      operatorId: 'qa-operator',
      evidenceReference: 'case-rollback'
    })).toThrow('Synthetic event persistence failure');
    expect(harness.client.database.prepare('SELECT status FROM delivery_jobs WHERE id = ?').get(job.id))
      .toEqual({ status: 'uncertain' });
    eventSpy.mockRestore();
  });

  it('runs the operator CLI against an existing database without creating or migrating one', async () => {
    const harness = createHarness();
    persist(harness, announcement('cli-uncertain', 'source-cli-uncertain', 1000));
    const job = harness.queue.claimNext('cli-worker');
    if (!job) throw new Error('Expected a delivery job to claim');
    harness.queue.markFailure(job.id, 'uncertain', 'AMBIGUOUS_TIMEOUT', 'Synthetic ambiguous outcome');
    const output: string[] = [];
    const migrationCount = harness.client.database.prepare(
      'SELECT COUNT(*) AS count FROM _migrations'
    ).get();

    await expect(executeUncertainCommand(['list', '--limit', '1'], {
      databasePath: join(harness.directory, 'test.sqlite'),
      operatorId: 'cli-operator',
      writeOutput: value => output.push(value)
    })).resolves.toBe(0);
    expect(JSON.parse(output[0] ?? '[]')).toMatchObject([{
      id: job.id,
      languageCode: 'ms',
      targetGroupJid: destinations.ms
    }]);
    expect(output.join('')).not.toContain('Synthetic ambiguous outcome');

    output.length = 0;
    await expect(executeUncertainCommand([
      'resolve', job.id,
      '--status', 'failed_permanent',
      '--confirm', job.id,
      '--evidence-ref', 'case-cli-003'
    ], {
      databasePath: join(harness.directory, 'test.sqlite'),
      operatorId: 'cli-operator',
      writeOutput: value => output.push(value)
    })).resolves.toBe(0);
    expect(JSON.parse(output[0] ?? '{}')).toMatchObject({
      jobId: job.id,
      status: 'failed_permanent',
      operatorId: 'cli-operator',
      evidenceReference: 'case-cli-003'
    });
    expect(harness.client.database.prepare(
      'SELECT status FROM delivery_jobs WHERE id = ?'
    ).get(job.id)).toEqual({ status: 'failed_permanent' });
    expect(harness.client.database.prepare(
      'SELECT COUNT(*) AS count FROM _migrations'
    ).get()).toEqual(migrationCount);
  });

  it('rejects unsafe or incomplete uncertain-delivery CLI commands', () => {
    expect(() => parseUncertainCommand(['resolve', 'job-1', '--status', 'pending']))
      .toThrow('--status must be sent or failed_permanent');
    expect(() => parseUncertainCommand([
      'resolve', 'job-1',
      '--status', 'sent',
      '--confirm', 'different-job',
      '--evidence-ref', 'case-1'
    ])).toThrow('--confirm must exactly match');
    expect(() => parseUncertainCommand([
      'resolve', 'job-1',
      '--status', 'failed_permanent',
      '--confirm', 'job-1',
      '--evidence-ref', 'case-1',
      '--outgoing-message-id', 'outgoing-1'
    ])).toThrow('--outgoing-message-id is allowed only with --status sent');
    expect(() => parseUncertainCommand(['list', '--limit', '101']))
      .toThrow('--limit must be an integer between 1 and 100');
  });

  it('does not create a database when the configured CLI database file is missing', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'suaraputra-missing-ops-db-'));
    const databasePath = join(directory, 'missing.sqlite');
    try {
      await expect(executeUncertainCommand(['list'], {
        databasePath,
        operatorId: 'cli-operator',
        writeOutput: () => undefined
      })).rejects.toThrow();
      expect(existsSync(databasePath)).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('quarantines confirmed sends when sent-state persistence fails', async () => {
    const harness = createHarness();
    persist(harness, announcement('post-send-persist', 'source-post-send-persist', 1000));
    vi.spyOn(harness.attemptTracker, 'markAttemptSent').mockImplementation(() => {
      throw new Error('synthetic database failure');
    });

    const dispatcher = createDispatcher(harness, {
      pacingMs: 0
    });
    expect(await dispatcher.dispatchOnce()).toBe('uncertain');
    expect(harness.adapter.getSentMessages()).toHaveLength(1);
    expect(harness.client.database.prepare(`
      SELECT status, attempts
      FROM delivery_jobs
      WHERE announcement_id = 'post-send-persist' AND language_code = 'ms'
    `).get()).toEqual({ status: 'sending', attempts: 1 });
    expect(harness.client.database.prepare(`
      SELECT status
      FROM delivery_attempts
      WHERE delivery_job_id = (
        SELECT id FROM delivery_jobs
        WHERE announcement_id = 'post-send-persist' AND language_code = 'ms'
      )
    `).get()).toEqual({ status: 'started' });
    expect(harness.client.database.prepare(`
      SELECT event_type, level, details_json
      FROM event_logs
      WHERE event_type = 'DELIVERY_POST_SEND_PERSISTENCE_FAILED'
    `).get()).toMatchObject({
      event_type: 'DELIVERY_POST_SEND_PERSISTENCE_FAILED',
      level: 'CRITICAL'
    });
    expect(JSON.parse((harness.client.database.prepare(`
      SELECT details_json
      FROM event_logs
      WHERE event_type = 'DELIVERY_POST_SEND_PERSISTENCE_FAILED'
    `).get() as { details_json: string }).details_json)).toMatchObject({
      automaticRetry: false,
      errorCode: 'Error'
    });
  });

  it('routes language outputs to trusted configured JIDs with target-bound idempotency', () => {
    const router = new MessageRouter(destinations);
    const jobs = router.createDeliveryJobs({
      announcementId: 'announcement',
      announcementSeq: 1,
      sourceTimestampMs: 1000,
      payloadType: 'TEXT',
      translations: (['ms', 'en', 'zh-CN', 'ta'] as const).map((languageCode) => ({ languageCode, content: languageCode }))
    });
    expect(jobs.map((job) => job.idempotencyKey)).toEqual([
      'announcement:ms:120000000002@g.us',
      'announcement:en:120000000003@g.us',
      'announcement:zh-CN:120000000004@g.us',
      'announcement:ta:120000000005@g.us'
    ]);
  });

  it('rejects incomplete or failed translations before queue insertion', () => {
    const harness = createHarness();
    const value = announcement('invalid-translations', 'source-invalid-translations', 1000);
    const sources = new SourceMessageRepository(harness.client);
    sources.insert(source(value.primarySourceMessageId, value.sourceTimestampMs));
    const tracer = new PipelineTracer({
      messageId: value.primarySourceMessageId,
      waSourceSentTimestampMs: value.sourceTimestampMs
    });

    expect(() => harness.queue.persistAnnouncement({
      announcement: value,
      sources: [{ sourceMessageId: value.primarySourceMessageId, role: 'primary' }],
      tracer,
      translations: [{
        id: 'invalid-ms',
        languageCode: 'ms',
        content: 'Rejected',
        validationStatus: 'failed',
        validationErrorsJson: '["missing URL"]'
      }]
    })).toThrow('did not pass validation');
    expect(tracer.checkpoints).toEqual([
      expect.objectContaining({ name: 'CP07_QUEUE_PERSIST', outcome: 'failed' })
    ]);
    expect(harness.client.database.prepare('SELECT COUNT(*) AS count FROM delivery_jobs').get())
      .toEqual({ count: 0 });
  });

  it('allows empty captions for image-only queue payloads', () => {
    const harness = createHarness();
    const value = announcement('image-only-empty', 'source-image-only-empty', 1000, 'IMAGE_ONLY');
    const sources = new SourceMessageRepository(harness.client);
    sources.insert(source(value.primarySourceMessageId, value.sourceTimestampMs));

    const result = harness.queue.persistAnnouncement({
      announcement: value,
      sources: [{ sourceMessageId: value.primarySourceMessageId, role: 'primary' }],
      translations: [],
      mediaLocalPath: 'synthetic-image.jpg',
      mediaMimeType: 'image/jpeg'
    });

    expect(result.jobs).toHaveLength(4);
  });

  it('converts invalid persisted payloads to permanent failures without sending', async () => {
    const harness = createHarness();
    persist(harness, announcement('invalid-persisted', 'source-invalid-persisted', 1000));
    harness.client.database.prepare(`
      UPDATE delivery_jobs SET text_content = NULL
      WHERE announcement_id = 'invalid-persisted' AND language_code = 'ms'
    `).run();

    const dispatcher = createDispatcher(harness, { pacingMs: 0 });
    await dispatcher.dispatchOnce();

    expect(harness.adapter.getSentMessages()).toHaveLength(0);
    expect(harness.client.database.prepare(`
      SELECT status, last_error_code
      FROM delivery_jobs
      WHERE announcement_id = 'invalid-persisted' AND language_code = 'ms'
    `).get()).toEqual({
      status: 'failed_permanent',
      last_error_code: 'INVALID_DELIVERY_PAYLOAD'
    });
    expect(harness.client.database.prepare(`
      SELECT status, failure_kind
      FROM delivery_attempts
      WHERE delivery_job_id = (
        SELECT id FROM delivery_jobs
        WHERE announcement_id = 'invalid-persisted' AND language_code = 'ms'
      )
    `).get()).toEqual({ status: 'failed', failure_kind: 'invalid' });
  });

  it('closes failed checkpoints and records each send operation as an attempt', async () => {
    const harness = createHarness({ faultModesByTarget: { [destinations.ms]: 'TRANSIENT_ERROR' } });
    persist(harness, announcement('attempts', 'source-attempts', 1000));
    const tracer = new PipelineTracer({
      messageId: 'attempts',
      waSourceSentTimestampMs: 1000
    });

    const dispatcher = createDispatcher(harness, {
      pacingMs: 0,
      tracerForJob: (job) => job.languageCode === 'ms' ? tracer : undefined
    });

    await dispatcher.dispatchOnce();

    expect(tracer.checkpoints).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'CP08_MSG_RECONSTRUCT', outcome: 'completed' }),
      expect.objectContaining({ name: 'CP09_DISPATCH_ms', outcome: 'failed' })
    ]));
    expect(() => tracer.finalizeJourney(Date.now())).toThrow(
      'Cannot finalize journey with failed checkpoints'
    );
    expect(harness.client.database.prepare(`
      SELECT status, failure_kind, attempt_number
      FROM delivery_attempts
      WHERE delivery_job_id = (SELECT id FROM delivery_jobs WHERE language_code = 'ms')
    `).get()).toMatchObject({
      status: 'failed',
      failure_kind: 'transient',
      attempt_number: 1
    });
  });

  it('drains an active dispatch before the dispatcher is stopped', async () => {
    const harness = createHarness({ latencyMs: 25 });
    const value = announcement('drain-active', 'source-drain-active', 1000);
    persist(harness, value);
    const dispatcher = createDispatcher(harness, {
      pacingMs: 0
    });

    const activeDispatch = dispatcher.dispatchOnce();
    expect(await dispatcher.stopAndDrain(1000)).toBe(true);
    expect(await activeDispatch).toBe('sent');
    expect(harness.adapter.getSentMessages()).toHaveLength(1);
    expect(await dispatcher.dispatchOnce()).toBe('idle');
  });

  it('records successful attempts and does not reopen a failed operation on retry', async () => {
    const harness = createHarness({ faultModesByTarget: { [destinations.ta]: 'TRANSIENT_ERROR' } });
    persist(harness, announcement('attempt-retry', 'source-attempt-retry', 1000));
    const firstDispatcher = createDispatcher(harness, { pacingMs: 0 });
    await firstDispatcher.dispatchUntilIdle();
    harness.client.database.prepare(`
      UPDATE delivery_jobs
      SET next_attempt_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE language_code = 'ta'
    `).run();
    const secondDispatcher = createDispatcher(harness, { adapter: new MockWhatsAppAdapter(), pacingMs: 0 });
    await secondDispatcher.dispatchUntilIdle();

    expect(harness.client.database.prepare(`
      SELECT status, attempt_number
      FROM delivery_attempts
      WHERE delivery_job_id = (SELECT id FROM delivery_jobs WHERE language_code = 'ta')
      ORDER BY attempt_number
    `).all()).toEqual([
      { status: 'failed', attempt_number: 1 },
      { status: 'sent', attempt_number: 2 }
    ]);
  });

  it('does not convert post-send journey finalization errors into delivery failures', async () => {
    const harness = createHarness();
    persist(harness, announcement('finalize-error', 'source-finalize-error', 1000));
    const tracer = new PipelineTracer({
      messageId: 'finalize-error',
      waSourceSentTimestampMs: 1000
    });
    vi.spyOn(tracer, 'finalizeJourney').mockImplementation(() => {
      throw new Error('synthetic telemetry failure');
    });
    const dispatcher = createDispatcher(harness, {
      pacingMs: 0,
      tracerForJob: (job) => job.languageOrder === 4 ? tracer : undefined
    });

    await dispatcher.dispatchUntilIdle(3);
    await expect(dispatcher.dispatchOnce()).rejects.toThrow('synthetic telemetry failure');
    expect(harness.client.database.prepare(`
      SELECT status FROM delivery_jobs
      WHERE announcement_id = 'finalize-error' AND language_order = 4
    `).get()).toEqual({ status: 'sent' });
    expect(harness.client.database.prepare(`
      SELECT status FROM delivery_attempts
      WHERE delivery_job_id = (
        SELECT id FROM delivery_jobs
        WHERE announcement_id = 'finalize-error' AND language_order = 4
      )
    `).get()).toEqual({ status: 'sent' });
  });

  it('records a successful recovery check when no leases are orphaned', () => {
    const harness = createHarness();
    expect(harness.queue.recoverOrphanedJobs()).toBe(0);
    expect(harness.client.database.prepare(`
      SELECT details_json FROM event_logs
      WHERE event_type = 'DELIVERY_LEASE_RECOVERY'
      ORDER BY id DESC LIMIT 1
    `).get()).toMatchObject({
      details_json: JSON.stringify({
        recovered: 0,
        outcome: 'none',
        automaticRetry: false
      })
    });
  });

  it('runs recovery before scheduling and clears its interval on shutdown', () => {
    const harness = createHarness();
    const setIntervalMock = vi.fn((callback: () => void, _intervalMs: number) => {
      callback();
      return 1 as unknown as ReturnType<typeof setInterval>;
    });
    const clearIntervalMock = vi.fn();
    const recover = vi.spyOn(harness.queue, 'recoverOrphanedJobs').mockReturnValue(2);
    const scheduler = new DeliveryRecoveryScheduler(harness.queue, harness.eventLogger, {
      intervalMs: 60_000,
      setInterval: setIntervalMock,
      clearInterval: clearIntervalMock
    });

    expect(scheduler.start()).toBe(2);
    expect(recover).toHaveBeenCalledTimes(2);
    expect(setIntervalMock).toHaveBeenCalledWith(expect.any(Function), 60_000);
    expect(scheduler.isRunning).toBe(true);

    scheduler.stop();
    expect(clearIntervalMock).toHaveBeenCalledWith(1);
    expect(scheduler.isRunning).toBe(false);
  });

  it('logs recovery failures without hiding the operational error', () => {
    const harness = createHarness();
    vi.spyOn(harness.queue, 'recoverOrphanedJobs').mockImplementation(() => {
      throw new Error('synthetic recovery failure');
    });
    const scheduler = new DeliveryRecoveryScheduler(harness.queue, harness.eventLogger, {
      setInterval: vi.fn(() => 1 as unknown as ReturnType<typeof setInterval>),
      clearInterval: vi.fn()
    });

    expect(scheduler.start()).toBe(0);
    expect(harness.client.database.prepare(`
      SELECT event_type, details_json FROM event_logs
      WHERE event_type = 'DELIVERY_RECOVERY_FAILED'
    `).get()).toMatchObject({ event_type: 'DELIVERY_RECOVERY_FAILED' });
  });
});
