import { deterministicId } from '../shared/crypto.js';
import type { SourceMessage } from '../shared/types.js';
import type { SourceMessageRepository } from '../database/repositories/source-message.repo.js';
import type { NormalizedInboundMessage, SupportedMessageKind } from '../whatsapp/adapter.js';
import { isSameWhatsAppIdentity } from '../whatsapp/adapter.js';
import { PipelineTracer } from '../observability/telemetry.js';
import { MessageDeduplicator } from './deduplicator.js';
import { MediaStore, type StoredMedia } from './media-store.js';
import { silentLogger, type AppLogger } from '../observability/logger.js';

export interface IngestionGatekeeperOptions {
  sourceGroupJid?: string;
  sourceGroupJids?: readonly string[];
  contentDedupWindowSeconds?: number;
  botJid?: string | null;
  botJidProvider?: string | string[] | null | (() => string | string[] | null);
  mediaStore: MediaStore;
  sources: SourceMessageRepository;
  logger?: AppLogger;
}

export type GateResult =
  | Readonly<{ accepted: false; reason: 'out_of_scope' | 'self_echo' | 'unsupported' | 'duplicate' }>
  | Readonly<{ accepted: true; source: SourceMessage; media: StoredMedia | null }>;

export class IngestionGatekeeper {
  private readonly sourceGroupJids: ReadonlySet<string>;
  private readonly deduplicator: MessageDeduplicator;
  private readonly options: IngestionGatekeeperOptions;

  constructor(options: IngestionGatekeeperOptions) {
    const sourceGroupJids = options.sourceGroupJids ?? (options.sourceGroupJid ? [options.sourceGroupJid] : []);
    if (sourceGroupJids.length === 0) throw new Error('At least one source group JID is required');
    this.sourceGroupJids = new Set(sourceGroupJids);
    this.deduplicator = new MessageDeduplicator(options.sources);
    this.options = options;
  }

  async evaluate(message: NormalizedInboundMessage): Promise<GateResult> {
    const tracer = message.tracer ?? new PipelineTracer({
      messageId: message.messageId,
      waSourceSentTimestampMs: message.timestampMs,
      logger: this.options.logger
    });
    tracer.startCheckpoint('CP03_GATE_CHECKS');
    const gate = (passed: boolean, name: string): boolean => {
      (this.options.logger ?? silentLogger).debug({
        traceId: tracer.traceId,
        checkpoint: 'CP03_GATE_CHECKS',
        gate: name,
        passed
      }, 'Ingestion gate evaluated');
      return passed;
    };
    if (!gate(this.sourceGroupJids.has(message.chatJid), 'GATE_1_SOURCE_GROUP')) {
      tracer.endCheckpoint('CP03_GATE_CHECKS', { rejectedGate: 1 });
      return { accepted: false, reason: 'out_of_scope' };
    }
    const botIdentitiesValue = typeof this.options.botJidProvider === 'function'
      ? this.options.botJidProvider()
      : this.options.botJidProvider ?? this.options.botJid ?? null;
    const botIdentities = Array.isArray(botIdentitiesValue) ? botIdentitiesValue : [botIdentitiesValue];
    if (!gate(
      !message.fromMe && !isSameWhatsAppIdentity([message.senderJid, message.senderAltJid], botIdentities),
      'GATE_2_SELF_ECHO'
    )) {
      tracer.endCheckpoint('CP03_GATE_CHECKS', { rejectedGate: 2 });
      return { accepted: false, reason: 'self_echo' };
    }
    const messageKind = this.isSupported(message.kind) ? message.kind : null;
    if (messageKind === null) {
      gate(false, 'GATE_3_SUPPORTED_KIND');
      tracer.endCheckpoint('CP03_GATE_CHECKS', { rejectedGate: 3 });
      return { accepted: false, reason: 'unsupported' };
    }
    gate(true, 'GATE_3_SUPPORTED_KIND');
    const contentHash = this.deduplicator.contentHash(message);
    const isDuplicate = this.deduplicator.isDuplicate(message) ||
      this.deduplicator.isRecentContentDuplicate(
        contentHash,
        message.timestampMs,
        (this.options.contentDedupWindowSeconds ?? 60) * 1000
      );
    if (!gate(!isDuplicate, 'GATE_4_DEDUPLICATION')) {
      tracer.endCheckpoint('CP03_GATE_CHECKS', { rejectedGate: 4 });
      return { accepted: false, reason: 'duplicate' };
    }

    let media: StoredMedia | null = null;
    if (message.media) {
      if (!message.media.buffer) throw new Error(`Image message ${message.messageId} has no media buffer`);
      media = await this.options.mediaStore.save(message.messageId, message.media.mimeType, message.media.buffer);
    }
    (this.options.logger ?? silentLogger).debug({
      traceId: tracer.traceId,
      checkpoint: 'CP03_GATE_CHECKS',
      gate: 'GATE_5_MEDIA_PERSISTENCE',
      passed: true
    }, 'Ingestion gate evaluated');
    const source = this.options.sources.insert({
      id: deterministicId('source', message.chatJid, message.messageId),
      chatJid: message.chatJid, messageId: message.messageId, senderJid: message.senderJid,
      senderPushName: message.senderPushName, timestampMs: message.timestampMs,
      messageKind,
      textContent: message.text, contentHash,
      quotedMessageId: message.quotedMessageId, quotedParticipantJid: message.quotedParticipantJid,
      quotedText: message.quotedText, mediaLocalPath: media?.localPath ?? null,
      mediaMimeType: media?.mimeType ?? message.media?.mimeType ?? null,
      mediaSha256Hex: media?.sha256Hex ?? message.media?.fileSha256Hex ?? null,
      rawPayloadJson: message.rawPayloadJson
    });
    tracer.endCheckpoint('CP03_GATE_CHECKS', { accepted: true });
    return { accepted: true, source, media };
  }

  private isSupported(kind: SupportedMessageKind): kind is Exclude<SupportedMessageKind, 'UNSUPPORTED'> {
    return kind === 'TEXT' || kind === 'IMAGE_CAPTION' || kind === 'IMAGE_ONLY';
  }
}
