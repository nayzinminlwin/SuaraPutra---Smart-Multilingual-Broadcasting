import type { EnvConfig } from '../config/env.js';
import { getSourceGroupJids } from '../config/groups.js';
import type { IWhatsAppAdapter, NormalizedInboundMessage } from '../whatsapp/adapter.js';
import { PipelineTracer } from '../observability/telemetry.js';
import { MediaStore } from './media-store.js';
import { AnnouncementPipeline, type AnnouncementPipelineOptions, type IngestionResult } from './announcement-pipeline.js';
import { IngestionGatekeeper, type IngestionGatekeeperOptions } from './gatekeeper.js';

export type { IngestionResult } from './announcement-pipeline.js';

export interface MessageIngestorOptions extends IngestionGatekeeperOptions, AnnouncementPipelineOptions {
  gatekeeper?: IngestionGatekeeper;
  announcementPipeline?: AnnouncementPipeline;
}

export class MessageIngestor {
  private readonly pendingQueue: Array<{
    message: NormalizedInboundMessage;
    arrivalSeq: number;
    queuedAt: bigint;
    resolve: (result: IngestionResult) => void;
    reject: (error: unknown) => void;
  }> = [];
  private arrivalSeq = 0;
  private isProcessing = false;
  private readonly gatekeeper: IngestionGatekeeper;
  private readonly pipeline: AnnouncementPipeline;

  constructor(options: MessageIngestorOptions) {
    this.gatekeeper = options.gatekeeper ?? new IngestionGatekeeper(options);
    this.pipeline = options.announcementPipeline ?? new AnnouncementPipeline(options);
  }

  recoverInterrupted(olderThanIso: string): Promise<number> {
    return this.pipeline.recoverInterrupted(olderThanIso);
  }

  attach(adapter: IWhatsAppAdapter): void {
    adapter.onMessage(message => this.enqueue(message).then(() => undefined));
  }

  enqueue(message: NormalizedInboundMessage): Promise<IngestionResult> {
    const tracer = message.tracer ?? new PipelineTracer({
      messageId: message.messageId,
      waSourceSentTimestampMs: message.timestampMs
    });
    if (!message.tracer) {
      tracer.startCheckpoint('CP01_INGEST_NORMALIZE');
      tracer.endCheckpoint('CP01_INGEST_NORMALIZE', { bypassedNormalizer: true, durationUs: 0 });
    }
    tracer.startCheckpoint('CP02_FIFO_WAIT');
    const task = new Promise<IngestionResult>((resolve, reject) => {
      this.pendingQueue.push({
        message: { ...message, tracer },
        arrivalSeq: this.arrivalSeq++,
        queuedAt: process.hrtime.bigint(),
        resolve,
        reject
      });
    });
    void this.drainQueue();
    return task;
  }

  private async drainQueue(): Promise<void> {
    if (this.isProcessing) return;
    this.isProcessing = true;
    try {
      while (this.pendingQueue.length > 0) {
        this.pendingQueue.sort((a, b) =>
          a.message.timestampMs - b.message.timestampMs || a.arrivalSeq - b.arrivalSeq
        );
        const item = this.pendingQueue.shift();
        if (!item) continue;
        item.message.tracer?.endCheckpoint('CP02_FIFO_WAIT', {
          queueConcurrency: 1,
          waitUs: Number((process.hrtime.bigint() - item.queuedAt) / 1000n)
        });
        try {
          item.resolve(await this.process(item.message));
        } catch (error) {
          item.reject(error);
        }
      }
    } finally {
      this.isProcessing = false;
      if (this.pendingQueue.length > 0) void this.drainQueue();
    }
  }

  private async process(message: NormalizedInboundMessage): Promise<IngestionResult> {
    const gate = await this.gatekeeper.evaluate(message);
    if (!gate.accepted) return { accepted: false, reason: gate.reason, message };
    return this.pipeline.process(message, gate);
  }
}

export function messageIngestorOptionsFromConfig(
  config: Pick<EnvConfig, 'WHATSAPP_SOURCE_GROUP_JID' | 'WHATSAPP_SOURCE_GROUP_JIDS' | 'CONTEXT_MAX_MESSAGES' | 'CONTEXT_WINDOW_SECONDS' | 'MEDIA_STORAGE_DIR' | 'MAX_MEDIA_BYTES' | 'WHATSAPP_MALAY_GROUP_JID' | 'WHATSAPP_ENGLISH_GROUP_JID' | 'WHATSAPP_MANDARIN_GROUP_JID' | 'WHATSAPP_TAMIL_GROUP_JID'>,
  dependencies: Omit<MessageIngestorOptions, 'sourceGroupJid' | 'sourceGroupJids' | 'contextMaxMessages' | 'contextWindowSeconds' | 'destinationGroups' | 'mediaStore'>
): MessageIngestorOptions {
  return {
    ...dependencies, sourceGroupJids: getSourceGroupJids(config),
    contextMaxMessages: config.CONTEXT_MAX_MESSAGES, contextWindowSeconds: config.CONTEXT_WINDOW_SECONDS,
    destinationGroups: {
      ms: config.WHATSAPP_MALAY_GROUP_JID,
      en: config.WHATSAPP_ENGLISH_GROUP_JID,
      'zh-CN': config.WHATSAPP_MANDARIN_GROUP_JID,
      ta: config.WHATSAPP_TAMIL_GROUP_JID
    },
    mediaStore: new MediaStore(config.MEDIA_STORAGE_DIR, config.MAX_MEDIA_BYTES)
  };
}
