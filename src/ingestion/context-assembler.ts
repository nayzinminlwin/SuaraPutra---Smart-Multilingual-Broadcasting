import { PipelineTracer } from '../observability/telemetry.js';
import type {
  SourceMessageContext,
  SourceMessageRepository
} from '../database/repositories/source-message.repo.js';
import type { NormalizedInboundMessage } from '../whatsapp/adapter.js';
import type { SourceMessage } from '../shared/types.js';
import { silentLogger, type AppLogger } from '../observability/logger.js';

export type AssembledContext = Readonly<{
  primary: NormalizedInboundMessage;
  quoted: SourceMessageContext | { messageId: string; text: string } | null;
  recent: readonly SourceMessageContext[];
  sourceMessageIds: readonly string[];
}>;

export class ContextAssembler {
  constructor(
    private readonly sources: SourceMessageRepository,
    private readonly maxMessages: number,
    private readonly windowSeconds: number,
    private readonly logger: AppLogger = silentLogger
  ) {
    if (!Number.isInteger(maxMessages) || maxMessages < 0) throw new Error('Context maxMessages must be non-negative');
    if (!Number.isInteger(windowSeconds) || windowSeconds <= 0) throw new Error('Context windowSeconds must be positive');
  }

  assemble(message: NormalizedInboundMessage, persisted: SourceMessage, pipelineTracer?: PipelineTracer): AssembledContext {
    const tracer = pipelineTracer ?? new PipelineTracer({
      messageId: message.messageId,
      waSourceSentTimestampMs: message.timestampMs,
      logger: this.logger
    });
    tracer.startCheckpoint('CP04_CONTEXT_ASSEMBLY');
    try {
      const quotedRecord = message.quotedMessageId
        ? this.sources.findQuoted(message.chatJid, message.quotedMessageId)
        : null;
      const quoted = quotedRecord ?? (
        message.quotedMessageId && message.quotedText
          ? { messageId: message.quotedMessageId, text: message.quotedText }
          : null
      );
      const recent = this.sources.findRecent(
        message.chatJid,
        Math.max(0, message.timestampMs - this.windowSeconds * 1000),
        this.maxMessages,
        message.timestampMs,
        message.messageId
      );
      const sourceMessageIds = [
        persisted.id,
        ...(quoted && 'id' in quoted ? [quoted.id] : []),
        ...recent.map(source => source.id)
      ];
      tracer.endCheckpoint('CP04_CONTEXT_ASSEMBLY', {
        quotedResolved: quoted !== null,
        recentCount: recent.length,
        sourceMessageIds
      });
      return { primary: message, quoted, recent, sourceMessageIds };
    } catch (error) {
      this.logger.error({
        traceId: tracer.traceId,
        checkpoint: 'CP04_CONTEXT_ASSEMBLY',
        messageId: message.messageId,
        errorCode: error instanceof Error ? error.name : 'CONTEXT_ASSEMBLY_ERROR'
      }, 'Context assembly failed');
      throw error;
    }
  }
}
