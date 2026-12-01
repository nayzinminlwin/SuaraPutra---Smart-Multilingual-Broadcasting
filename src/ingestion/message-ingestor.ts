import type { EnvConfig } from '../config/env.js';
import { getSourceGroupJids } from '../config/groups.js';
import type { IWhatsAppAdapter, NormalizedInboundMessage } from '../whatsapp/adapter.js';
import { PipelineTracer } from '../observability/telemetry.js';
import { MediaStore } from './media-store.js';
import { AnnouncementPipeline, type AnnouncementPipelineOptions, type IngestionResult } from './announcement-pipeline.js';
import { IngestionGatekeeper, type IngestionGatekeeperOptions } from './gatekeeper.js';
import { silentLogger } from '../observability/logger.js';
import type { AppLogger } from '../observability/logger.js';

export type { IngestionResult } from './announcement-pipeline.js';

export interface MessageIngestorOptions extends IngestionGatekeeperOptions, AnnouncementPipelineOptions {
  gatekeeper?: IngestionGatekeeper;
  announcementPipeline?: AnnouncementPipeline;
  maxIngestionQueueSize?: number;
}

export class MessageIngestor {
  private readonly pendingQueue: Array<{
    message: NormalizedInboundMessage;
    arrivalSeq: number;
    queuedAt: bigint;
    queueDepthAtEnqueue: number;
    resolve: (result: IngestionResult) => void;
    reject: (error: unknown) => void;
  }> = [];
  private arrivalSeq = 0;
  private isProcessing = false;
  private shuttingDown = false;
  private readonly drainWaiters = new Set<() => void>();
  private readonly maxIngestionQueueSize: number;
  private readonly gatekeeper: IngestionGatekeeper;
  private readonly pipeline: AnnouncementPipeline;
  private readonly logger: AppLogger;

  constructor(options: MessageIngestorOptions) {
    this.maxIngestionQueueSize = positiveInteger(
      options.maxIngestionQueueSize,
      100,
      'maxIngestionQueueSize'
    );
    this.logger = options.logger ?? silentLogger;
    this.gatekeeper = options.gatekeeper ?? new IngestionGatekeeper(options);
    this.pipeline = options.announcementPipeline ?? new AnnouncementPipeline(options);
  }

  recoverInterrupted(olderThanIso: string): Promise<number> {
    return this.pipeline.recoverInterrupted(olderThanIso);
  }

  attach(adapter: IWhatsAppAdapter): void {
    adapter.onMessage(message => this.enqueue(message).then(() => undefined));
  }

  async drainAndStop(timeoutMs: number): Promise<boolean> {
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
      throw new RangeError('Ingestion drain timeout must be a non-negative finite number');
    }
    this.shuttingDown = true;
    if (!this.isProcessing && this.pendingQueue.length === 0) return true;

    let resolveDrained: (() => void) | undefined;
    const drained = new Promise<void>((resolve) => {
      resolveDrained = resolve;
      this.drainWaiters.add(resolve);
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        drained.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs);
        })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (resolveDrained) this.drainWaiters.delete(resolveDrained);
    }
  }

  enqueue(message: NormalizedInboundMessage): Promise<IngestionResult> {
    if (this.shuttingDown) {
      return Promise.resolve({
        accepted: false,
        reason: 'shutting_down',
        message: releaseMediaBuffer(message)
      });
    }
    const tracer = message.tracer ?? new PipelineTracer({
      messageId: message.messageId,
      waSourceSentTimestampMs: message.timestampMs,
      logger: this.logger
    });
    if (!message.tracer) {
      tracer.startCheckpoint('CP01_INGEST_NORMALIZE');
      tracer.endCheckpoint('CP01_INGEST_NORMALIZE', { bypassedNormalizer: true, durationUs: 0 });
    }
    tracer.startCheckpoint('CP02_FIFO_WAIT');
    if (this.pendingQueue.length >= this.maxIngestionQueueSize) {
      const queueDepth = this.pendingQueue.length;
      tracer.endCheckpoint('CP02_FIFO_WAIT', {
        queueDepth,
        maxQueueSize: this.maxIngestionQueueSize,
        rejected: 'backpressure'
      });
      this.logger.warn({
        traceId: tracer.traceId,
        messageId: message.messageId,
        queueDepth,
        maxQueueSize: this.maxIngestionQueueSize
      }, 'Ingestion queue is full; inbound message rejected');
      return Promise.resolve({
        accepted: false,
        reason: 'queue_full',
        message: releaseMediaBuffer(message)
      });
    }

    const task = new Promise<IngestionResult>((resolve, reject) => {
      const queuedMessage = {
        ...message,
        media: message.media ? { ...message.media } : null,
        tracer
      };
      const item = {
        message: queuedMessage,
        arrivalSeq: this.arrivalSeq++,
        queuedAt: process.hrtime.bigint(),
        queueDepthAtEnqueue: this.pendingQueue.length + 1,
        resolve,
        reject
      };
      this.insertPending(item);
    });
    void this.drainQueue();
    return task;
  }

  private async drainQueue(): Promise<void> {
    if (this.isProcessing) return;
    this.isProcessing = true;
    try {
      while (this.pendingQueue.length > 0) {
        const item = this.pendingQueue.shift();
        if (!item) continue;
        item.message.tracer?.endCheckpoint('CP02_FIFO_WAIT', {
          queueConcurrency: 1,
          waitUs: Number((process.hrtime.bigint() - item.queuedAt) / 1000n),
          queueDepth: this.pendingQueue.length,
          queueDepthAtEnqueue: item.queueDepthAtEnqueue,
          maxQueueSize: this.maxIngestionQueueSize
        });
        try {
          item.resolve(await this.process(item.message));
        } catch (error) {
          item.reject(error);
        }
      }
    } finally {
      this.isProcessing = false;
      if (this.pendingQueue.length > 0) {
        void this.drainQueue();
      } else {
        for (const resolve of this.drainWaiters) resolve();
        this.drainWaiters.clear();
      }
    }
  }

  private async process(message: NormalizedInboundMessage): Promise<IngestionResult> {
    const processedMessage = releaseMediaBuffer(message);
    const gate = await this.gatekeeper.evaluate(message);
    if (!gate.accepted) return { accepted: false, reason: gate.reason, message: processedMessage };
    return this.pipeline.process(processedMessage, gate);
  }

  private insertPending(item: {
    message: NormalizedInboundMessage;
    arrivalSeq: number;
    queuedAt: bigint;
    queueDepthAtEnqueue: number;
    resolve: (result: IngestionResult) => void;
    reject: (error: unknown) => void;
  }): void {
    let low = 0;
    let high = this.pendingQueue.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      const existing = this.pendingQueue[middle];
      if (!existing) throw new Error('Pending ingestion queue index is out of bounds');
      const orderedBefore = existing.message.timestampMs < item.message.timestampMs ||
        (existing.message.timestampMs === item.message.timestampMs && existing.arrivalSeq < item.arrivalSeq);
      if (orderedBefore) low = middle + 1;
      else high = middle;
    }
    this.pendingQueue.splice(low, 0, item);
  }
}

export function messageIngestorOptionsFromConfig(
  config: Pick<EnvConfig, 'WHATSAPP_SOURCE_GROUP_JID' | 'WHATSAPP_SOURCE_GROUP_JIDS' | 'CONTEXT_MAX_MESSAGES' | 'CONTEXT_WINDOW_SECONDS' | 'MEDIA_STORAGE_DIR' | 'MAX_MEDIA_BYTES' | 'CONTENT_DEDUP_WINDOW_SECONDS' | 'MAX_INGESTION_QUEUE_SIZE'>,
  dependencies: Omit<MessageIngestorOptions, 'sourceGroupJid' | 'sourceGroupJids' | 'contextMaxMessages' | 'contextWindowSeconds' | 'mediaStore' | 'contentDedupWindowSeconds' | 'maxIngestionQueueSize'>
): MessageIngestorOptions {
  return {
    ...dependencies, sourceGroupJids: getSourceGroupJids(config),
    contextMaxMessages: config.CONTEXT_MAX_MESSAGES, contextWindowSeconds: config.CONTEXT_WINDOW_SECONDS,
    contentDedupWindowSeconds: config.CONTENT_DEDUP_WINDOW_SECONDS,
    maxIngestionQueueSize: config.MAX_INGESTION_QUEUE_SIZE,
    mediaStore: new MediaStore(config.MEDIA_STORAGE_DIR, config.MAX_MEDIA_BYTES)
  };
}

function positiveInteger(value: number | undefined, defaultValue: number, name: string): number {
  const resolved = value ?? defaultValue;
  if (!Number.isInteger(resolved) || resolved < 1) {
    throw new RangeError(`${name} must be a positive integer`);
  }
  return resolved;
}

function releaseMediaBuffer(message: NormalizedInboundMessage): NormalizedInboundMessage {
  if (!message.media?.buffer) return message;
  return {
    ...message,
    media: { ...message.media, buffer: null }
  };
}
