import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import { DatabaseClient } from '../../src/database/client.js';
import { MigrationRunner } from '../../src/database/migrator.js';
import { AnnouncementRepository } from '../../src/database/repositories/announcement.repo.js';
import { DeliveryJobRepository } from '../../src/database/repositories/delivery-job.repo.js';
import { DeliveryAttemptRepository } from '../../src/database/repositories/delivery-attempt.repo.js';
import { EventLogRepository } from '../../src/database/repositories/event-log.repo.js';
import { DeliveryQueue } from '../../src/delivery/queue.js';
import { DeliveryAttemptTracker } from '../../src/delivery/attempt-tracker.js';
import { DeliveryEventLogger } from '../../src/delivery/event-logger.js';
import { AnnouncementReconciler } from '../../src/delivery/reconciler.js';
import { SourceMessageRepository } from '../../src/database/repositories/source-message.repo.js';
import { TranslationRepository } from '../../src/database/repositories/translation.repo.js';
import { AiProcessor } from '../../src/ai/ai-processor.js';
import { MockModelProvider } from '../../src/ai/model-provider.js';
import type { ModelGenerateRequest } from '../../src/ai/model-provider.js';
import { ContextAssembler } from '../../src/ingestion/context-assembler.js';
import { MediaStore } from '../../src/ingestion/media-store.js';
import { MessageIngestor } from '../../src/ingestion/message-ingestor.js';
import { IngestionGatekeeper } from '../../src/ingestion/gatekeeper.js';
import { normalizeUpsert } from '../../src/whatsapp/event-normalizer.js';
import { deterministicId, sha256Hex } from '../../src/shared/crypto.js';
import type { NormalizedInboundMessage } from '../../src/whatsapp/adapter.js';
import type { AppLogger } from '../../src/observability/logger.js';

const sourceJid = '120000000001@g.us';
const additionalSourceJid = '120000000006@g.us';
const destinationGroups = {
  ms: '120000000002@g.us',
  en: '120000000003@g.us',
  'zh-CN': '120000000004@g.us',
  ta: '120000000005@g.us'
} as const;

describe('Phase 3 ingestion pipeline', () => {
  const resources: Array<{ client: DatabaseClient; directory: string }> = [];

  afterEach(() => {
    for (const resource of resources.splice(0)) {
      resource.client.close();
      rmSync(resource.directory, { recursive: true, force: true });
    }
  });

  function createIngestor(
    aiProcessor?: AiProcessor,
    botJidProvider?: () => string | string[] | null,
    sourceGroupJids: readonly string[] = [sourceJid],
    maxIngestionQueueSize = 100,
    logger?: AppLogger,
    mediaFileCheck?: (path: string) => Promise<boolean>
  ) {
    const directory = mkdtempSync(join(tmpdir(), 'suaraputra-phase3-'));
    const client = new DatabaseClient(join(directory, 'test.sqlite'));
    new MigrationRunner(client).migrate();
    resources.push({ client, directory });
    const sources = new SourceMessageRepository(client);
    const announcements = new AnnouncementRepository(client);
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
    const queue = new DeliveryQueue(
      client,
      announcements,
      new TranslationRepository(client),
      jobs,
      destinationGroups,
      { eventLogger, attemptTracker }
    );
    const ingestionOptions = {
      sourceGroupJids,
      botJid: botJidProvider ? undefined : '60100000000@s.whatsapp.net',
      botJidProvider,
      contextMaxMessages: 5,
      contextWindowSeconds: 300,
      mediaStore: new MediaStore(join(directory, 'media'), 1024 * 1024),
      sources,
      announcements,
      database: client,
      aiProcessor,
      logger,
      mediaFileCheck,
      onAnnouncementReady: (announcement: Parameters<typeof queue.persistAnnouncement>[0]) => {
        queue.persistAnnouncement(announcement);
      },
      maxIngestionQueueSize
    };
    const gatekeeper = new IngestionGatekeeper(ingestionOptions);
    return {
      directory,
      client,
      sources,
      announcements,
      gatekeeper,
      ingestor: new MessageIngestor({ ...ingestionOptions, gatekeeper })
    };
  }

  function textMessage(
    messageId: string,
    timestampMs = 1794227520000,
    text = 'Community notice https://upm.edu.my/notice'
  ): NormalizedInboundMessage {
    return {
      chatJid: sourceJid, messageId, senderJid: '60100000001@s.whatsapp.net',
      senderPushName: null, fromMe: false, timestampMs, kind: 'TEXT',
      text, quotedMessageId: null,
      quotedParticipantJid: null, quotedText: null, media: null, rawPayloadJson: '{}'
    };
  }

  it('drops out-of-scope, self-echo, unsupported, and duplicate messages at their gates', async () => {
    const { ingestor, sources } = createIngestor();
    const base: NormalizedInboundMessage = {
      chatJid: sourceJid, messageId: 'gate-message', senderJid: '60100000001@s.whatsapp.net',
      senderPushName: null, fromMe: false, timestampMs: 1794227520000, kind: 'TEXT',
      text: 'Synthetic notice', quotedMessageId: null, quotedParticipantJid: null, quotedText: null,
      media: null, rawPayloadJson: '{}'
    };
    expect((await ingestor.enqueue({ ...base, chatJid: '120000000099@g.us' })).reason).toBe('out_of_scope');
    expect((await ingestor.enqueue({ ...base, messageId: 'self', fromMe: true })).reason).toBe('self_echo');
    expect((await ingestor.enqueue({ ...base, messageId: 'unsupported', kind: 'UNSUPPORTED' })).reason).toBe('unsupported');
    expect((await ingestor.enqueue(base)).accepted).toBe(true);
    expect((await ingestor.enqueue(base)).reason).toBe('duplicate');
    expect(sources.findById('does-not-exist')).toBeNull();
  });

  it('accepts messages from each configured source group and keeps context scoped by chat', async () => {
    const { ingestor, sources } = createIngestor(undefined, undefined, [sourceJid, additionalSourceJid]);
    const first = textMessage('primary-message');
    const second = {
      ...textMessage('additional-message', 1794227520000, 'Independent notice https://upm.edu.my/other'),
      chatJid: additionalSourceJid
    };

    const firstResult = await ingestor.enqueue(first);
    const secondResult = await ingestor.enqueue(second);

    expect(firstResult.accepted).toBe(true);
    expect(secondResult.accepted).toBe(true);
    expect(secondResult.context?.recent).toEqual([]);
    expect(sources.findQuoted(sourceJid, first.messageId)).not.toBeNull();
    expect(sources.findQuoted(additionalSourceJid, second.messageId)).not.toBeNull();
  });

  it('resolves the current bot JID dynamically for self-echo filtering', async () => {
    let currentBotJid: string | null = null;
    const { ingestor } = createIngestor(undefined, () => currentBotJid);
    const message = textMessage('dynamic-bot');
    currentBotJid = message.senderJid;

    expect((await ingestor.enqueue(message)).reason).toBe('self_echo');

    currentBotJid = '60100000002@s.whatsapp.net';
    expect((await ingestor.enqueue({ ...message, messageId: 'after-connect' })).accepted).toBe(true);
  });

  it('filters self-echoes through all configured phone and LID identities', async () => {
    const { ingestor } = createIngestor(undefined, () => [
      '60199999999@s.whatsapp.net',
      '5544332211@lid'
    ]);

    expect((await ingestor.enqueue({
      ...textMessage('lid-self-echo'),
      senderJid: '5544332211:2@lid'
    })).reason).toBe('self_echo');
    expect((await ingestor.enqueue({
      ...textMessage('phone-alt-self-echo'),
      senderJid: '60100000001@s.whatsapp.net',
      senderAltJid: '60199999999:1@s.whatsapp.net'
    })).reason).toBe('self_echo');
  });

  it('uses the architecture-defined content hash formulas', async () => {
    const { ingestor, sources } = createIngestor();
    const message: NormalizedInboundMessage = {
      chatJid: sourceJid, messageId: 'hash-message', senderJid: '60100000001@s.whatsapp.net',
      senderPushName: null, fromMe: false, timestampMs: 1794227520000, kind: 'TEXT',
      text: '  A   notice\nwith spacing  ', quotedMessageId: null, quotedParticipantJid: null,
      quotedText: null, media: null, rawPayloadJson: '{}'
    };
    await ingestor.enqueue(message);
    expect(sources.findById(deterministicId('source', message.chatJid, message.messageId))?.contentHash)
      .toBe(sha256Hex('A notice with spacing'));
  });

  it('skips an oversized image with a warning and continues the upsert batch', () => {
    const logger = pino({ level: 'silent' });
    const warning = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const messages = normalizeUpsert({
      type: 'notify',
      messages: [
        {
          key: { remoteJid: sourceJid, id: 'oversized-image' },
          messageTimestamp: 100,
          message: { imageMessage: { mimetype: 'image/jpeg', fileLength: 2048 } }
        },
        {
          key: { remoteJid: sourceJid, id: 'following-text' },
          messageTimestamp: 101,
          message: { conversation: 'Synthetic follow-up' }
        }
      ]
    }, {}, { maxMediaBytes: 1024, logger });

    expect(messages.map(message => message.messageId)).toEqual(['following-text']);
    expect(warning).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: 'oversized-image', errorCode: 'MediaSizeExceededError' }),
      'Inbound media exceeded configured size limit'
    );
    expect(error).not.toHaveBeenCalled();
    warning.mockRestore();
    error.mockRestore();
  });

  it('persists image media and releases the inbound buffer before returning', async () => {
    const { ingestor, directory, client } = createIngestor();
    const raw = JSON.parse(readFileSync(join(process.cwd(), 'tests', 'fixtures', 'baileys-events', '07_multi_message_split_announcement.json'), 'utf8')) as unknown;
    const messages = normalizeUpsert(raw, {
      'fixture-07-caption': Buffer.from('synthetic-caption-image'),
      'fixture-07-image': Buffer.from('synthetic-image-only')
    }, { maxMediaBytes: 1024 });
    const captionBuffer = messages[1]?.media?.buffer;
    const imageBuffer = messages[2]?.media?.buffer;
    if (!captionBuffer || !imageBuffer) throw new Error('Expected normalized media buffers');
    const captionResult = await ingestor.enqueue(messages[1]);
    const imageResult = await ingestor.enqueue(messages[2]);
    expect(captionResult.message.media?.buffer).toBeNull();
    expect(imageResult.message.media?.buffer).toBeNull();
    expect(messages[1]?.media?.buffer).toBe(captionBuffer);
    expect(messages[2]?.media?.buffer).toBe(imageBuffer);
    expect(client.database.prepare('SELECT COUNT(*) AS count FROM source_messages').get()).toEqual({ count: 2 });
    expect(readFileSync(join(directory, 'media', 'fixture-07-caption.jpg')).byteLength).toBeGreaterThan(0);
    expect(readFileSync(join(directory, 'media', 'fixture-07-image.jpg')).byteLength).toBeGreaterThan(0);
    expect(client.database.prepare(
      'SELECT content_hash FROM source_messages WHERE message_id = ?'
    ).get('fixture-07-caption')).toEqual({
      content_hash: sha256Hex(`${sha256Hex(captionBuffer)}:See the attached schedule.`)
    });
    expect(client.database.prepare(
      'SELECT content_hash FROM source_messages WHERE message_id = ?'
    ).get('fixture-07-image')).toEqual({
      content_hash: sha256Hex(sha256Hex(imageBuffer))
    });
    expect(client.database.prepare('SELECT COUNT(*) AS count FROM delivery_jobs').get()).toEqual({ count: 4 });
  });

  it('reuses the normalizer tracer and sorts pending messages by timestamp', async () => {
    let markFirstStarted: (() => void) | undefined;
    let releaseFirst: (() => void) | undefined;
    const firstStarted = new Promise<void>(resolve => { markFirstStarted = resolve; });
    const firstRelease = new Promise<void>(resolve => { releaseFirst = resolve; });
    let calls = 0;
    const processor = new AiProcessor({
      provider: new MockModelProvider([(request: ModelGenerateRequest) => {
        calls += 1;
        if (calls === 1) {
          markFirstStarted?.();
          return firstRelease.then(() => ({
            id: request.id, score: 8,
            English: 'Notice https://upm.edu.my/notice',
            Malay: 'Notis https://upm.edu.my/notice',
            Tamil: 'அறிவிப்பு https://upm.edu.my/notice',
            Mandarin: '通知 https://upm.edu.my/notice'
          }));
        }
        return {
          id: request.id, score: 8,
          English: 'Notice https://upm.edu.my/notice',
          Malay: 'Notis https://upm.edu.my/notice',
          Tamil: 'அறிவிப்பு https://upm.edu.my/notice',
          Mandarin: '通知 https://upm.edu.my/notice'
        };
      }]),
      sleep: async () => undefined
    });
    const { ingestor, client } = createIngestor(processor);
    const first = ingestor.enqueue(textMessage('slow-first', 3000, 'First notice https://upm.edu.my/notice'));
    await firstStarted;
    const early = ingestor.enqueue(textMessage('early-pending', 2000, 'Early notice https://upm.edu.my/notice'));
    const middle = ingestor.enqueue(textMessage('middle-pending', 2000, 'Middle notice https://upm.edu.my/notice'));
    releaseFirst?.();
    const results = await Promise.all([first, early, middle]);

    expect(results.every(result => result.accepted)).toBe(true);
    expect(client.database.prepare(
      'SELECT message_id FROM source_messages ORDER BY ingestion_seq ASC'
    ).all()).toEqual([
      { message_id: 'slow-first' },
      { message_id: 'early-pending' },
      { message_id: 'middle-pending' }
    ]);
    expect(results[0].message.tracer?.getCheckpoints().map(checkpoint => checkpoint.name))
      .toContain('CP02_FIFO_WAIT');
  });

  it('rejects new work at queue capacity and records waiting depth', async () => {
    let markFirstStarted: (() => void) | undefined;
    let releaseFirst: (() => void) | undefined;
    const firstStarted = new Promise<void>(resolve => { markFirstStarted = resolve; });
    const provider = new MockModelProvider([ (request: ModelGenerateRequest) => {
        if (request.content === 'Active notice') {
          markFirstStarted?.();
          return new Promise<unknown>(resolve => {
            releaseFirst = () => resolve({
              id: request.id,
              score: 8,
              English: 'Active notice',
              Malay: 'Notis aktif',
              Tamil: 'செயலில் அறிவிப்பு',
              Mandarin: '活动通知'
            });
          });
        }
        return {
          id: request.id,
          score: 8,
          English: 'Queued notice',
          Malay: 'Notis beratur',
          Tamil: 'வரிசை அறிவிப்பு',
          Mandarin: '排队通知'
        };
      }]);
    const logger = pino({ level: 'silent' });
    const warning = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const { ingestor } = createIngestor(
      new AiProcessor({ provider, sleep: async () => undefined }),
      undefined,
      [sourceJid],
      2,
      logger
    );

    const active = ingestor.enqueue(textMessage('backpressure-active', 1000, 'Active notice'));
    await firstStarted;
    const queuedOne = ingestor.enqueue(textMessage('backpressure-one', 2000, 'Queued one'));
    const queuedTwo = ingestor.enqueue(textMessage('backpressure-two', 3000, 'Queued two'));
    const rejected = await ingestor.enqueue(textMessage('backpressure-rejected', 4000, 'Rejected notice'));

    expect(rejected).toMatchObject({ accepted: false, reason: 'queue_full' });
    expect(rejected.message.media).toBeNull();
    expect(warning).toHaveBeenCalledWith(expect.objectContaining({
      traceId: expect.any(String),
      messageId: 'backpressure-rejected',
      queueDepth: 2,
      maxQueueSize: 2
    }), 'Ingestion queue is full; inbound message rejected');

    releaseFirst?.();
    const completed = await Promise.all([active, queuedOne, queuedTwo]);
    const queuedCheckpoint = completed[2].message.tracer?.getCheckpoints().find(checkpoint =>
      checkpoint.name === 'CP02_FIFO_WAIT'
    );
    expect(queuedCheckpoint?.metadata).toMatchObject({
      queueDepthAtEnqueue: 2,
      maxQueueSize: 2
    });
    warning.mockRestore();
  });

  it('stops admission and reports a timeout while active ingestion remains drainable', async () => {
    const { ingestor, gatekeeper } = createIngestor();
    let releaseGate: (() => void) | undefined;
    const gateRelease = new Promise<void>((resolve) => { releaseGate = resolve; });
    vi.spyOn(gatekeeper, 'evaluate').mockImplementation(async () => {
      await gateRelease;
      return { accepted: false, reason: 'unsupported' };
    });

    const active = ingestor.enqueue(textMessage('shutdown-active'));
    expect(await ingestor.drainAndStop(1)).toBe(false);
    await expect(ingestor.enqueue(textMessage('shutdown-rejected'))).resolves.toMatchObject({
      accepted: false,
      reason: 'shutting_down'
    });

    releaseGate?.();
    await expect(active).resolves.toMatchObject({ accepted: false, reason: 'unsupported' });
    expect(await ingestor.drainAndStop(100)).toBe(true);
  });

  it('rejects repeated content within the configured deduplication window', async () => {
    const { ingestor, client } = createIngestor();

    expect((await ingestor.enqueue(textMessage('content-first', 100_000, 'Same announcement'))).accepted).toBe(true);
    expect((await ingestor.enqueue(textMessage('content-duplicate', 110_000, 'Same announcement'))).reason)
      .toBe('duplicate');
    expect((await ingestor.enqueue(textMessage('content-near-earlier', 50_000, 'Same announcement'))).reason)
      .toBe('duplicate');
    expect((await ingestor.enqueue(textMessage('content-outside-earlier', 39_000, 'Same announcement'))).accepted)
      .toBe(true);
    expect((await ingestor.enqueue(textMessage('content-after-window', 161_000, 'Same announcement'))).accepted)
      .toBe(true);
    expect(client.database.prepare('SELECT COUNT(*) AS count FROM source_messages').get()).toEqual({ count: 3 });
  });

  it('serializes a chronological burst and preserves bounded quoted context', async () => {
    const { ingestor, sources, client } = createIngestor();
    const raw = JSON.parse(readFileSync(join(process.cwd(), 'tests', 'fixtures', 'baileys-events', '07_multi_message_split_announcement.json'), 'utf8')) as unknown;
    const messages = normalizeUpsert(raw, {
      'fixture-07-caption': Buffer.from('synthetic-caption-image'),
      'fixture-07-image': Buffer.from('synthetic-image-only')
    }, { maxMediaBytes: 1024 });
    const results = await Promise.all(messages.map(message => ingestor.enqueue(message)));
    expect(results.map(result => result.message.messageId)).toEqual([
      'fixture-07-text', 'fixture-07-caption', 'fixture-07-image'
    ]);
    expect(['fixture-07-text', 'fixture-07-caption', 'fixture-07-image'].map(messageId =>
      sources.findById(deterministicId('source', sourceJid, messageId))?.messageId
    )).toEqual([
      'fixture-07-text', 'fixture-07-caption', 'fixture-07-image'
    ]);
    expect(results[2].announcementId).toBeDefined();
    expect(client.database.prepare('SELECT COUNT(*) AS count FROM announcements').get()).toEqual({ count: 1 });
  });

  it('resolves a quoted message from the persisted source record before fallback text', async () => {
    const { client, sources } = createIngestor();
    const original = sources.insert({
      id: 'original', chatJid: sourceJid, messageId: 'quoted-id', senderJid: 'person@s.whatsapp.net',
      timestampMs: 1794227520000, messageKind: 'TEXT', textContent: 'Original notice',
      contentHash: 'hash-original', rawPayloadJson: '{}'
    });
    const message: NormalizedInboundMessage = {
      chatJid: sourceJid, messageId: 'reply', senderJid: 'person@s.whatsapp.net', senderPushName: null,
      fromMe: false, timestampMs: 1794227580000, kind: 'TEXT', text: 'More details',
      quotedMessageId: 'quoted-id', quotedParticipantJid: null, quotedText: 'Fallback',
      media: null, rawPayloadJson: '{}'
    };
    const context = new ContextAssembler(sources, 5, 300).assemble(message, original);
    expect(context.quoted).toMatchObject({ id: 'original', textContent: 'Original notice' });
    expect(context.sourceMessageIds).toContain('original');
    expect(client.database.prepare('SELECT COUNT(*) AS count FROM source_messages').get()).toEqual({ count: 1 });
  });

  it('durably records ignored AI results with the primary source and no delivery jobs', async () => {
    const id = 'ignored-durable';
    const processor = new AiProcessor({
      provider: new MockModelProvider([(request: ModelGenerateRequest) => ({
        id: request.id,
        score: 2,
        English: null,
        Malay: null,
        Tamil: null,
        Mandarin: null
      })]),
      sleep: async () => undefined
    });
    const { ingestor, client } = createIngestor(processor);

    await ingestor.enqueue(textMessage(id));

    expect(client.database.prepare(
      'SELECT classification, evaluation_score, status FROM announcements'
    ).get()).toEqual({ classification: 'not_announcement', evaluation_score: 2, status: 'ignored' });
    expect(client.database.prepare(
      "SELECT role FROM announcement_sources WHERE role = 'primary'"
    ).get()).toEqual({ role: 'primary' });
    expect(client.database.prepare('SELECT COUNT(*) AS count FROM delivery_jobs').get()).toEqual({ count: 0 });
  });

  it('holds exhausted provider failures without masking them as missing announcements', async () => {
    const processor = new AiProcessor({
      provider: new MockModelProvider([], [
        Object.assign(new Error('Service Unavailable'), { status: 503 }),
        Object.assign(new Error('Service Unavailable'), { status: 503 }),
        Object.assign(new Error('Service Unavailable'), { status: 503 })
      ]),
      sleep: async () => undefined
    });
    const { ingestor, client } = createIngestor(processor);

    await expect(ingestor.enqueue(textMessage('provider-held'))).resolves.toMatchObject({ accepted: true });

    expect(client.database.prepare('SELECT status FROM announcements').get()).toEqual({
      status: 'held_validation_failed'
    });
    expect(client.database.prepare('SELECT COUNT(*) AS count FROM delivery_jobs').get()).toEqual({ count: 0 });
  });

  it('logs unexpected AI persistence failures with a safe trace and keeps the announcement held', async () => {
    const logger = pino({ level: 'silent' });
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const eventLogs: Pick<EventLogRepository, 'append' | 'appendAiTokenUsage'> = {
      append: event => {
        if (event.eventType === 'AI_IGNORED') throw new Error('synthetic private failure detail');
        return 1;
      },
      appendAiTokenUsage: () => 1
    };
    const processor = new AiProcessor({
      provider: new MockModelProvider([(request: ModelGenerateRequest) => ({
        id: request.id,
        score: 2,
        English: null,
        Malay: null,
        Tamil: null,
        Mandarin: null
      })]),
      eventLogs,
      sleep: async () => undefined
    });
    const { ingestor, client } = createIngestor(processor, undefined, [sourceJid], 100, logger);

    const result = await ingestor.enqueue(textMessage('unexpected-ai-persistence'));
    const announcementId = result.announcementId;
    if (!announcementId) throw new Error('Expected an announcement ID');

    expect(client.database.prepare(
      'SELECT status FROM announcements WHERE id = ?'
    ).get(announcementId)).toEqual({ status: 'held_validation_failed' });
    expect(client.database.prepare(
      'SELECT COUNT(*) AS count FROM delivery_jobs WHERE announcement_id = ?'
    ).get(announcementId)).toEqual({ count: 0 });
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(expect.objectContaining({
      traceId: expect.any(String),
      announcementId,
      errorCode: 'Error'
    }), 'Announcement AI processing failed; holding announcement');
    expect(error.mock.calls[0]?.[0]).not.toHaveProperty('message');
  });

  it('persists returned translations as failed when validation remains invalid', async () => {
    const invalid = {
      id: 'placeholder',
      score: 8,
      English: 'Notice without the required URL',
      Malay: 'Notis tanpa URL diperlukan',
      Tamil: 'தேவையான URL இல்லாத அறிவிப்பு',
      Mandarin: '缺少所需网址的通知'
    };
    const processor = new AiProcessor({
      provider: new MockModelProvider([
        (request: ModelGenerateRequest) => ({ ...invalid, id: request.id }),
        (request: ModelGenerateRequest) => ({ ...invalid, id: request.id })
      ]),
      sleep: async () => undefined
    });
    const { ingestor, client } = createIngestor(processor);

    await ingestor.enqueue(textMessage('validation-held'));

    expect(client.database.prepare(
      "SELECT status FROM announcements WHERE status = 'held_validation_failed'"
    ).get()).toEqual({ status: 'held_validation_failed' });
    expect(client.database.prepare(
      "SELECT COUNT(*) AS count FROM translations WHERE validation_status = 'failed'"
    ).get()).toEqual({ count: 4 });
    expect(client.database.prepare('SELECT COUNT(*) AS count FROM delivery_jobs').get()).toEqual({ count: 0 });
  });

  it('recovers stale processing announcements in chronological order', async () => {
    const calls: string[] = [];
    const processor = new AiProcessor({
      provider: new MockModelProvider([(request: ModelGenerateRequest) => {
        calls.push(request.id);
        return {
          id: request.id,
          score: 8,
          English: 'English notice https://upm.edu.my/notice',
          Malay: 'Notis https://upm.edu.my/notice',
          Tamil: 'அறிவிப்பு https://upm.edu.my/notice',
          Mandarin: '通知 https://upm.edu.my/notice'
        };
      }]),
      sleep: async () => undefined
    });
    const harness = createIngestor(processor);
    const source = harness.sources.insert({
      id: 'recovery-source',
      chatJid: sourceJid,
      messageId: 'recovery-source',
      senderJid: 'person@s.whatsapp.net',
      timestampMs: 1794227520000,
      messageKind: 'TEXT',
      textContent: 'Notice https://upm.edu.my/notice',
      contentHash: 'recovery-hash',
      rawPayloadJson: '{}'
    });
    harness.announcements.createWithSources({
      id: 'recovery-announcement',
      primarySourceMessageId: source.id,
      sourceTimestampMs: source.timestampMs,
      classification: 'announcement',
      evaluationScore: 0,
      status: 'processing',
      payloadType: 'TEXT'
    }, [{ sourceMessageId: source.id, role: 'primary' }]);
    harness.client.database.prepare(
      "UPDATE announcements SET updated_at = '2000-01-01T00:00:00.000Z' WHERE id = ?"
    ).run('recovery-announcement');

    await expect(harness.ingestor.recoverInterrupted('2020-01-01T00:00:00.000Z')).resolves.toBe(1);
    expect(calls).toEqual(['recovery-announcement']);
    expect(harness.client.database.prepare(
      'SELECT status FROM announcements WHERE id = ?'
    ).get('recovery-announcement')).toEqual({ status: 'queued' });
    expect(harness.client.database.prepare(
      'SELECT COUNT(*) AS count FROM delivery_jobs WHERE announcement_id = ?'
    ).get('recovery-announcement')).toEqual({ count: 4 });
  });

  it('recovers image work only when media exists and keeps caption MIME metadata usable', async () => {
    const logger = pino({ level: 'silent' });
    const warning = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const processor = new AiProcessor({
      provider: new MockModelProvider([(request: ModelGenerateRequest) => ({
        id: request.id,
        score: 10,
        English: 'English poster caption',
        Malay: 'Kapsyen poster Bahasa Melayu',
        Tamil: 'தமிழ் சுவரொட்டி',
        Mandarin: '海报说明'
      })]),
      sleep: async () => undefined
    });
    const harness = createIngestor(processor, undefined, [sourceJid], 100, logger);
    const mediaStore = new MediaStore(join(harness.directory, 'media'), 1024);
    const stored = await mediaStore.save('recover-image-only', 'image/jpeg', Buffer.from('synthetic image'));

    const insertInterruptedImage = (
      id: string,
      mediaLocalPath: string,
      messageKind: 'IMAGE_ONLY' | 'IMAGE_CAPTION' = 'IMAGE_ONLY',
      mediaMimeType: string | null = 'image/jpeg'
    ) => {
      const source = harness.sources.insert({
        id: `${id}-source`,
        chatJid: sourceJid,
        messageId: `${id}-source`,
        senderJid: 'person@s.whatsapp.net',
        timestampMs: 1794227520000,
        messageKind,
        textContent: messageKind === 'IMAGE_CAPTION' ? 'Details are on the attached poster.' : null,
        contentHash: `hash-${id}`,
        mediaLocalPath,
        mediaMimeType,
        rawPayloadJson: '{}'
      });
      harness.announcements.createWithSources({
        id,
        primarySourceMessageId: source.id,
        sourceTimestampMs: source.timestampMs,
        classification: 'announcement',
        evaluationScore: 0,
        status: 'processing',
        payloadType: messageKind,
        mediaLocalPath,
        mediaMimeType
      }, [{ sourceMessageId: source.id, role: 'primary' }]);
      harness.client.database.prepare(
        "UPDATE announcements SET updated_at = '2000-01-01T00:00:00.000Z' WHERE id = ?"
      ).run(id);
    };

    insertInterruptedImage('recover-image-only', stored.localPath);
    insertInterruptedImage('recover-image-caption', stored.localPath, 'IMAGE_CAPTION', null);
    insertInterruptedImage('missing-image-only', join(harness.directory, 'media', 'missing.jpg'));
    insertInterruptedImage(
      'missing-image-caption',
      join(harness.directory, 'media', 'missing-caption.jpg'),
      'IMAGE_CAPTION'
    );
    await expect(harness.ingestor.recoverInterrupted('2020-01-01T00:00:00.000Z')).resolves.toBe(2);

    expect(harness.client.database.prepare(
      'SELECT payload_type, status FROM announcements WHERE id = ?'
    ).get('recover-image-only')).toEqual({ payload_type: 'IMAGE_ONLY', status: 'queued' });
    expect(harness.client.database.prepare(
      'SELECT COUNT(*) AS count FROM delivery_jobs WHERE announcement_id = ? AND payload_type = ?'
    ).get('recover-image-only', 'IMAGE_ONLY')).toEqual({ count: 4 });
    expect(harness.client.database.prepare(
      'SELECT payload_type, status FROM announcements WHERE id = ?'
    ).get('recover-image-caption')).toEqual({
      payload_type: 'IMAGE_CAPTION',
      status: 'queued'
    });
    expect(harness.client.database.prepare(
      'SELECT COUNT(*) AS count FROM delivery_jobs WHERE announcement_id = ? AND media_mime_type = ?'
    ).get('recover-image-caption', 'application/octet-stream')).toEqual({ count: 4 });
    expect(harness.client.database.prepare(
      'SELECT status FROM announcements WHERE id = ?'
    ).get('missing-image-only')).toEqual({ status: 'held_validation_failed' });
    expect(harness.client.database.prepare(
      'SELECT status FROM announcements WHERE id = ?'
    ).get('missing-image-caption')).toEqual({ status: 'held_validation_failed' });
    expect(harness.client.database.prepare(
      'SELECT COUNT(*) AS count FROM delivery_jobs WHERE announcement_id = ?'
    ).get('missing-image-only')).toEqual({ count: 0 });
    expect(harness.client.database.prepare(
      'SELECT COUNT(*) AS count FROM delivery_jobs WHERE announcement_id = ?'
    ).get('missing-image-caption')).toEqual({ count: 0 });
    expect(warning).toHaveBeenCalledWith({
      announcementId: 'missing-image-only',
      errorCode: 'MEDIA_FILE_UNAVAILABLE'
    }, 'Interrupted image announcement media is unavailable');
    expect(warning).toHaveBeenCalledWith({
      announcementId: 'missing-image-caption',
      errorCode: 'MEDIA_FILE_UNAVAILABLE'
    }, 'Interrupted image announcement media is unavailable');
    warning.mockRestore();
  });

  it('holds interrupted image work when media access fails without aborting recovery', async () => {
    const logger = pino({ level: 'silent' });
    const warning = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const mediaLocalPath = 'synthetic-unreadable-media.jpg';
    const mediaFileCheck = vi.fn(async (path: string) => {
      if (path === mediaLocalPath) {
        throw Object.assign(new Error('Synthetic permission failure'), { code: 'EACCES' });
      }
      return true;
    });
    const harness = createIngestor(undefined, undefined, [sourceJid], 100, logger, mediaFileCheck);
    const source = harness.sources.insert({
      id: 'unreadable-media-source',
      chatJid: sourceJid,
      messageId: 'unreadable-media-source',
      senderJid: 'person@s.whatsapp.net',
      timestampMs: 1794227520000,
      messageKind: 'IMAGE_CAPTION',
      textContent: 'Synthetic caption',
      contentHash: 'hash-unreadable-media',
      mediaLocalPath,
      mediaMimeType: 'image/jpeg',
      rawPayloadJson: '{}'
    });
    harness.announcements.createWithSources({
      id: 'unreadable-media-announcement',
      primarySourceMessageId: source.id,
      sourceTimestampMs: source.timestampMs,
      classification: 'announcement',
      evaluationScore: 0,
      status: 'processing',
      payloadType: 'IMAGE_CAPTION',
      mediaLocalPath,
      mediaMimeType: 'image/jpeg'
    }, [{ sourceMessageId: source.id, role: 'primary' }]);
    harness.client.database.prepare(
      "UPDATE announcements SET updated_at = '2000-01-01T00:00:00.000Z' WHERE id = ?"
    ).run('unreadable-media-announcement');
    const recoverableMediaPath = join(harness.directory, 'media', 'recoverable.jpg');
    const recoverableSource = harness.sources.insert({
      id: 'recoverable-media-source',
      chatJid: sourceJid,
      messageId: 'recoverable-media-source',
      senderJid: 'person@s.whatsapp.net',
      timestampMs: 1794227521000,
      messageKind: 'IMAGE_ONLY',
      textContent: null,
      contentHash: 'hash-recoverable-media',
      mediaLocalPath: recoverableMediaPath,
      mediaMimeType: 'image/jpeg',
      rawPayloadJson: '{}'
    });
    harness.announcements.createWithSources({
      id: 'recoverable-media-announcement',
      primarySourceMessageId: recoverableSource.id,
      sourceTimestampMs: recoverableSource.timestampMs,
      classification: 'announcement',
      evaluationScore: 0,
      status: 'processing',
      payloadType: 'IMAGE_ONLY',
      mediaLocalPath: recoverableMediaPath,
      mediaMimeType: 'image/jpeg'
    }, [{ sourceMessageId: recoverableSource.id, role: 'primary' }]);
    harness.client.database.prepare(
      "UPDATE announcements SET updated_at = '2000-01-01T00:00:00.000Z' WHERE id = ?"
    ).run('recoverable-media-announcement');

    await expect(
      harness.ingestor.recoverInterrupted('2020-01-01T00:00:00.000Z')
    ).resolves.toBe(1);

    expect(mediaFileCheck).toHaveBeenCalledTimes(2);
    expect(harness.client.database.prepare(
      'SELECT status FROM announcements WHERE id = ?'
    ).get('unreadable-media-announcement')).toEqual({ status: 'held_validation_failed' });
    expect(harness.client.database.prepare(
      'SELECT COUNT(*) AS count FROM delivery_jobs WHERE announcement_id = ?'
    ).get('unreadable-media-announcement')).toEqual({ count: 0 });
    expect(harness.client.database.prepare(
      'SELECT status FROM announcements WHERE id = ?'
    ).get('recoverable-media-announcement')).toEqual({ status: 'queued' });
    expect(harness.client.database.prepare(
      'SELECT COUNT(*) AS count FROM delivery_jobs WHERE announcement_id = ?'
    ).get('recoverable-media-announcement')).toEqual({ count: 4 });
    expect(warning).toHaveBeenCalledWith({
      announcementId: 'unreadable-media-announcement',
      errorCode: 'MEDIA_FILE_UNREADABLE'
    }, 'Interrupted image announcement media is unavailable');
    warning.mockRestore();
  });

  it('rate limits AI calls while recovering interrupted announcements', async () => {
    const calls: string[] = [];
    const waits: number[] = [];
    let now = 0;
    const processor = new AiProcessor({
      provider: new MockModelProvider([(request: ModelGenerateRequest) => {
        calls.push(request.id);
        return {
          id: request.id,
          score: 8,
          English: 'English notice https://upm.edu.my/notice',
          Malay: 'Notis https://upm.edu.my/notice',
          Tamil: 'அறிவிப்பு https://upm.edu.my/notice',
          Mandarin: '通知 https://upm.edu.my/notice'
        };
      }]),
      rateLimitRpm: 10,
      now: () => now,
      sleep: async milliseconds => {
        waits.push(milliseconds);
        now += milliseconds;
      }
    });
    const { ingestor, sources, announcements, client } = createIngestor(processor);
    for (let index = 0; index < 11; index += 1) {
      const sourceId = `recovery-rate-source-${index}`;
      const announcementId = `recovery-rate-announcement-${index}`;
      const source = sources.insert({
        id: sourceId,
        chatJid: sourceJid,
        messageId: sourceId,
        senderJid: 'person@s.whatsapp.net',
        timestampMs: 1794227520000 + index,
        messageKind: 'TEXT',
        textContent: 'Notice https://upm.edu.my/notice',
        contentHash: `recovery-rate-hash-${index}`,
        rawPayloadJson: '{}'
      });
      announcements.createWithSources({
        id: announcementId,
        primarySourceMessageId: source.id,
        sourceTimestampMs: source.timestampMs,
        classification: 'announcement',
        evaluationScore: 0,
        status: 'processing',
        payloadType: 'TEXT'
      }, [{ sourceMessageId: source.id, role: 'primary' }]);
      client.database.prepare(
        "UPDATE announcements SET updated_at = '2000-01-01T00:00:00.000Z' WHERE id = ?"
      ).run(announcementId);
    }

    await expect(ingestor.recoverInterrupted('2020-01-01T00:00:00.000Z')).resolves.toBe(11);

    expect(calls).toHaveLength(11);
    expect(waits).toEqual([6000]);
  });
});
