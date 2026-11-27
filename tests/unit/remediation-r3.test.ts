import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApplication } from '../../src/app.js';
import type { EnvConfig } from '../../src/config/env.js';
import { DatabaseClient } from '../../src/database/client.js';
import { MigrationRunner } from '../../src/database/migrator.js';
import { AnnouncementRepository } from '../../src/database/repositories/announcement.repo.js';
import { DeliveryAttemptRepository } from '../../src/database/repositories/delivery-attempt.repo.js';
import { DeliveryJobRepository } from '../../src/database/repositories/delivery-job.repo.js';
import { EventLogRepository, type EventLogInput } from '../../src/database/repositories/event-log.repo.js';
import { SourceMessageRepository } from '../../src/database/repositories/source-message.repo.js';
import { TranslationRepository } from '../../src/database/repositories/translation.repo.js';
import { DeliveryAttemptTracker } from '../../src/delivery/attempt-tracker.js';
import { DeliveryEventLogger } from '../../src/delivery/event-logger.js';
import { DeliveryQueue } from '../../src/delivery/queue.js';
import { AnnouncementReconciler } from '../../src/delivery/reconciler.js';
import { AnnouncementPipeline } from '../../src/ingestion/announcement-pipeline.js';
import { IngestionGatekeeper } from '../../src/ingestion/gatekeeper.js';
import { MediaStore } from '../../src/ingestion/media-store.js';
import { PipelineTracer } from '../../src/observability/telemetry.js';
import type { AnnouncementInput, SourceMessageInput } from '../../src/shared/types.js';
import type { NormalizedInboundMessage } from '../../src/whatsapp/adapter.js';
import { MockWhatsAppAdapter } from '../../src/whatsapp/mock-adapter.js';

const sourceJid = '120000000001@g.us';
const destinations = {
  ms: '120000000002@g.us',
  en: '120000000003@g.us',
  'zh-CN': '120000000004@g.us',
  ta: '120000000005@g.us'
} as const;

describe('remediation R3 extracted components', () => {
  const resources: Array<{ client: DatabaseClient; directory: string }> = [];
  const applications: Array<ReturnType<typeof createApplication>> = [];
  const applicationDirectories: string[] = [];

  afterEach(async () => {
    for (const application of applications.splice(0)) await application.stop();
    for (const resource of resources.splice(0)) {
      resource.client.close();
      rmSync(resource.directory, { recursive: true, force: true });
    }
    for (const directory of applicationDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function createHarness(options: { onTerminal?: (announcementId: string) => void } = {}) {
    const directory = mkdtempSync(join(tmpdir(), 'suaraputra-r3-'));
    const client = new DatabaseClient(join(directory, 'test.sqlite'));
    new MigrationRunner(client).migrate();
    resources.push({ client, directory });
    const sources = new SourceMessageRepository(client);
    const announcements = new AnnouncementRepository(client);
    const jobs = new DeliveryJobRepository(client);
    const translations = new TranslationRepository(client);
    const eventLogger = new DeliveryEventLogger(new EventLogRepository(client));
    const reconciler = new AnnouncementReconciler(jobs, announcements, eventLogger, options.onTerminal);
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
      translations,
      jobs,
      destinations,
      { eventLogger, attemptTracker }
    );
    return {
      directory,
      client,
      sources,
      announcements,
      jobs,
      translations,
      eventLogger,
      reconciler,
      attemptTracker,
      queue
    };
  }

  function sourceInput(
    id: string,
    timestampMs = 1000,
    messageKind: SourceMessageInput['messageKind'] = 'TEXT',
    mediaLocalPath: string | null = null
  ): SourceMessageInput {
    return {
      id,
      chatJid: sourceJid,
      messageId: id,
      senderJid: '60100000001@s.whatsapp.net',
      timestampMs,
      messageKind,
      textContent: messageKind === 'IMAGE_ONLY' ? null : `Synthetic ${id}`,
      contentHash: `hash-${id}`,
      mediaLocalPath,
      mediaMimeType: mediaLocalPath ? 'image/jpeg' : null,
      rawPayloadJson: '{}'
    };
  }

  function persist(harness: ReturnType<typeof createHarness>, id: string): void {
    const source = sourceInput(`source-${id}`);
    harness.sources.insert(source);
    const announcement: AnnouncementInput = {
      id,
      primarySourceMessageId: source.id,
      sourceTimestampMs: source.timestampMs,
      classification: 'announcement',
      evaluationScore: 8,
      status: 'processing',
      payloadType: 'TEXT'
    };
    harness.queue.persistAnnouncement({
      announcement,
      sources: [{ sourceMessageId: source.id, role: 'primary' }],
      translations: (['ms', 'en', 'zh-CN', 'ta'] as const).map((languageCode, index) => ({
        id: `${id}-${index}`,
        languageCode,
        content: `Synthetic translation ${languageCode}`,
        validationStatus: 'passed' as const
      }))
    });
  }

  function applicationConfig(directory: string): EnvConfig {
    return {
      NODE_ENV: 'test',
      LOG_LEVEL: 'error',
      DATABASE_URL: join(directory, 'automation.sqlite'),
      MEDIA_STORAGE_DIR: join(directory, 'media'),
      WHATSAPP_ADAPTER_MODE: 'mock',
      WHATSAPP_AUTH_DIR: join(directory, 'auth'),
      WHATSAPP_SOURCE_GROUP_JID: sourceJid,
      WHATSAPP_MALAY_GROUP_JID: destinations.ms,
      WHATSAPP_ENGLISH_GROUP_JID: destinations.en,
      WHATSAPP_MANDARIN_GROUP_JID: destinations['zh-CN'],
      WHATSAPP_TAMIL_GROUP_JID: destinations.ta,
      AI_PROVIDER: 'mock',
      AI_MODEL: 'test-model',
      AI_API_KEY: 'synthetic-key',
      AI_RATE_LIMIT_RPM: 10,
      ANNOUNCEMENT_SCORE_THRESHOLD: 4,
      CONTEXT_MAX_MESSAGES: 5,
      CONTEXT_WINDOW_SECONDS: 300,
      MAX_CONCURRENT_INGESTIONS: 1,
      MAX_INGESTION_QUEUE_SIZE: 100,
      CONTENT_DEDUP_WINDOW_SECONDS: 60,
      MAX_MEDIA_BYTES: 1024 * 1024,
      DELIVERY_POLL_INTERVAL_MS: 200,
      DELIVERY_PACING_MS: 500,
      DELIVERY_SEND_TIMEOUT_MS: 5000,
      DATA_RETENTION_DAYS: 14,
      BROADCAST_KILL_SWITCH: false,
      WEB_ADMIN_ENABLED: 'false',
      WEB_ADMIN_PORT: 3000
    };
  }

  it('logs delivery events through named methods and preserves safe details', () => {
    const logged: EventLogInput[] = [];
    const events = new DeliveryEventLogger({
      append(input) {
        logged.push(input);
        return logged.length;
      }
    });

    events.logJobStateChanged('job-1', 'sending', 'uncertain', 'WARN', { errorCode: 'AMBIGUOUS' });

    expect(logged).toEqual([{
      eventType: 'DELIVERY_JOB_STATE_CHANGED',
      relatedEntityType: 'delivery_job',
      relatedEntityId: 'job-1',
      level: 'WARN',
      details: { from: 'sending', to: 'uncertain', errorCode: 'AMBIGUOUS' }
    }]);
  });

  it('reconciles from terminal jobs and invokes the terminal callback', () => {
    const terminal: string[] = [];
    const harness = createHarness({ onTerminal: id => terminal.push(id) });
    persist(harness, 'reconcile-single-job');
    harness.client.database.prepare(
      "DELETE FROM delivery_jobs WHERE announcement_id = ? AND language_code != 'ms'"
    ).run('reconcile-single-job');
    const job = harness.jobs.claimNext('reconcile-worker');
    if (!job) throw new Error('Expected the remaining delivery job to be claimable');
    harness.jobs.markSent(job.id, 'outgoing-reconcile');

    harness.reconciler.reconcileAnnouncementStatus(job.id);

    expect(harness.announcements.findById('reconcile-single-job')?.status).toBe('completed');
    expect(terminal).toEqual(['reconcile-single-job']);
  });

  it('tracks attempt and delivery transitions transactionally', () => {
    const harness = createHarness();
    persist(harness, 'tracked-attempt');
    const job = harness.jobs.claimNext('attempt-worker');
    if (!job) throw new Error('Expected a delivery job to be claimable');
    const attempt = harness.attemptTracker.startAttempt(job.id, job.attempts);

    harness.attemptTracker.markAttemptFailedAndJobFailure(
      attempt.id,
      job.id,
      'retry_wait',
      'transient',
      'TEMPORARY_FAILURE',
      'Synthetic temporary failure',
      '2999-01-01T00:00:00.000Z'
    );

    expect(harness.jobs.findById(job.id)?.status).toBe('retry_wait');
    expect(harness.client.database.prepare(
      'SELECT status, failure_kind, error_code FROM delivery_attempts WHERE id = ?'
    ).get(attempt.id)).toEqual({
      status: 'failed',
      failure_kind: 'transient',
      error_code: 'TEMPORARY_FAILURE'
    });
  });

  it('rejects out-of-scope messages and persists accepted media before releasing its buffer', async () => {
    const harness = createHarness();
    const mediaStore = new MediaStore(join(harness.directory, 'media'), 1024);
    const gatekeeper = new IngestionGatekeeper({
      sourceGroupJid: sourceJid,
      botJid: '60100000000@s.whatsapp.net',
      mediaStore,
      sources: harness.sources
    });
    const message = (chatJid: string, messageId: string): NormalizedInboundMessage => ({
      chatJid,
      messageId,
      senderJid: '60100000001@s.whatsapp.net',
      senderPushName: null,
      fromMe: false,
      timestampMs: 1000,
      kind: 'IMAGE_ONLY',
      text: null,
      quotedMessageId: null,
      quotedParticipantJid: null,
      quotedText: null,
      media: {
        mimeType: 'image/jpeg',
        fileSha256Hex: null,
        fileLengthBytes: 15,
        buffer: Buffer.from('synthetic image')
      },
      rawPayloadJson: '{}'
    });

    expect(await gatekeeper.evaluate(message('120000000099@g.us', 'out-of-scope')))
      .toEqual({ accepted: false, reason: 'out_of_scope' });
    const accepted = await gatekeeper.evaluate(message(sourceJid, 'persisted-image'));
    expect(accepted.accepted).toBe(true);
    if (!accepted.accepted || !accepted.media) throw new Error('Expected media to be persisted');
    expect(readFileSync(accepted.media.localPath).toString()).toBe('synthetic image');
    expect(harness.sources.findById(accepted.source.id)?.mediaLocalPath).toBe(accepted.media.localPath);
    expect(accepted.source.messageKind).toBe('IMAGE_ONLY');

    const duplicate = await gatekeeper.evaluate(message(sourceJid, 'persisted-image'));
    expect(duplicate).toEqual({ accepted: false, reason: 'duplicate' });
  });

  it('handles image-only passthrough without invoking AI or changing the delivery contract', async () => {
    const harness = createHarness();
    const mediaStore = new MediaStore(join(harness.directory, 'media'), 1024);
    const media = await mediaStore.save('passthrough-image', 'image/jpeg', Buffer.from('synthetic image'));
    const source = harness.sources.insert(sourceInput(
      'passthrough-image',
      1000,
      'IMAGE_ONLY',
      media.localPath
    ));
    const tracer = new PipelineTracer({
      messageId: source.messageId,
      waSourceSentTimestampMs: source.timestampMs
    });
    const pipeline = new AnnouncementPipeline({
      contextMaxMessages: 5,
      contextWindowSeconds: 300,
      sources: harness.sources,
      announcements: harness.announcements,
      database: harness.client,
      translations: harness.translations,
      onAnnouncementReady: (announcement) => {
        harness.queue.persistAnnouncement(announcement);
      }
    });
    const message: NormalizedInboundMessage = {
      tracer,
      chatJid: sourceJid,
      messageId: source.messageId,
      senderJid: source.senderJid,
      senderPushName: null,
      fromMe: false,
      timestampMs: source.timestampMs,
      kind: 'IMAGE_ONLY',
      text: null,
      quotedMessageId: null,
      quotedParticipantJid: null,
      quotedText: null,
      media: {
        mimeType: 'image/jpeg',
        fileSha256Hex: media.sha256Hex,
        fileLengthBytes: media.byteLength,
        buffer: null
      },
      rawPayloadJson: '{}'
    };

    const result = await pipeline.process(message, { accepted: true, source, media });

    expect(result.announcementId).toBeDefined();
    expect(harness.client.database.prepare(
      'SELECT payload_type, status FROM announcements WHERE id = ?'
    ).get(result.announcementId)).toEqual({ payload_type: 'IMAGE_ONLY', status: 'queued' });
    expect(harness.client.database.prepare(
      'SELECT COUNT(*) AS count FROM delivery_jobs WHERE announcement_id = ? AND payload_type = ?'
    ).get(result.announcementId, 'IMAGE_ONLY')).toEqual({ count: 4 });
    expect(tracer.checkpoints).toContainEqual(expect.objectContaining({
      name: 'CP07_QUEUE_PERSIST',
      outcome: 'completed'
    }));
  });

  it('wires injected extracted services through the application composition root', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'suaraputra-r3-app-'));
    applicationDirectories.push(directory);
    const config = applicationConfig(directory);
    const client = new DatabaseClient(config.DATABASE_URL, config);
    new MigrationRunner(client).migrate();
    const sources = new SourceMessageRepository(client);
    const announcements = new AnnouncementRepository(client);
    const translations = new TranslationRepository(client);
    const jobs = new DeliveryJobRepository(client);
    const eventLogger = new DeliveryEventLogger(new EventLogRepository(client));
    const reconciler = new AnnouncementReconciler(jobs, announcements, eventLogger);
    const attemptTracker = new DeliveryAttemptTracker(
      client,
      new DeliveryAttemptRepository(client),
      jobs,
      eventLogger,
      reconciler
    );
    const gatekeeper = new IngestionGatekeeper({
      sourceGroupJid: sourceJid,
      mediaStore: new MediaStore(config.MEDIA_STORAGE_DIR, config.MAX_MEDIA_BYTES),
      sources
    });
    const pipeline = new AnnouncementPipeline({
      contextMaxMessages: config.CONTEXT_MAX_MESSAGES,
      contextWindowSeconds: config.CONTEXT_WINDOW_SECONDS,
      sources,
      announcements,
      database: client,
      translations,
      onAnnouncementReady: (announcement) => {
        application.queue.persistAnnouncement(announcement);
      }
    });
    const source = sources.insert(sourceInput('injected-pipeline-source'));
    const evaluate = vi.spyOn(gatekeeper, 'evaluate').mockResolvedValue({
      accepted: true,
      source,
      media: null
    });
    const process = vi.spyOn(pipeline, 'process').mockImplementation(async message => ({
      accepted: true,
      message
    }));
    const logClaimed = vi.spyOn(eventLogger, 'logJobClaimed');
    const markAttemptSent = vi.spyOn(attemptTracker, 'markAttemptSent');
    const reconcile = vi.spyOn(reconciler, 'reconcileAnnouncementStatus');
    const adapter = new MockWhatsAppAdapter();
    const application = createApplication({
      config,
      adapter,
      startDeliveryLoop: false,
      dependencies: {
        database: client,
        sources,
        announcements,
        translations,
        jobs,
        events: new EventLogRepository(client),
        deliveryEventLogger: eventLogger,
        deliveryAttemptTracker: attemptTracker,
        announcementReconciler: reconciler,
        ingestionGatekeeper: gatekeeper,
        announcementPipeline: pipeline
      }
    });
    applications.push(application);

    await application.start();
    await adapter.injectSyntheticUpsert({
      type: 'notify',
      messages: [{
        key: { remoteJid: sourceJid, fromMe: false, id: 'injected-ingestion', participant: '60100000001@s.whatsapp.net' },
        messageTimestamp: 1000,
        message: { conversation: 'Synthetic notice' }
      }]
    });
    application.queue.persistAnnouncement({
      announcement: {
        id: 'injected-delivery',
        primarySourceMessageId: source.id,
        sourceTimestampMs: source.timestampMs,
        classification: 'announcement',
        evaluationScore: 8,
        status: 'processing',
        payloadType: 'TEXT'
      },
      sources: [{ sourceMessageId: source.id, role: 'primary' }],
      translations: (['ms', 'en', 'zh-CN', 'ta'] as const).map((languageCode, index) => ({
        id: `injected-${index}`,
        languageCode,
        content: `Synthetic ${languageCode}`,
        validationStatus: 'passed' as const
      }))
    });

    expect(evaluate).toHaveBeenCalledOnce();
    expect(process).toHaveBeenCalledOnce();
    expect(await application.dispatcher.dispatchOnce()).toBe('sent');
    expect(logClaimed).toHaveBeenCalledOnce();
    expect(markAttemptSent).toHaveBeenCalledOnce();
    expect(reconcile).toHaveBeenCalledOnce();
  });
});
