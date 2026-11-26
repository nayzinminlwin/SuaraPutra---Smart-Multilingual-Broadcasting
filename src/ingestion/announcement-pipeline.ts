import { deterministicId, newId } from '../shared/crypto.js';
import type { LanguageCode } from '../config/groups.js';
import type { DatabaseClient } from '../database/client.js';
import { AnnouncementRepository } from '../database/repositories/announcement.repo.js';
import { DeliveryJobRepository } from '../database/repositories/delivery-job.repo.js';
import { SourceMessageRepository } from '../database/repositories/source-message.repo.js';
import { TranslationRepository } from '../database/repositories/translation.repo.js';
import type { SourceMessage } from '../shared/types.js';
import type { NormalizedInboundMessage } from '../whatsapp/adapter.js';
import { PipelineTracer } from '../observability/telemetry.js';
import { ContextAssembler, type AssembledContext } from './context-assembler.js';
import type { GateResult } from './gatekeeper.js';
import type { AiProcessor } from '../ai/ai-processor.js';
import type { DeliveryQueue } from '../delivery/queue.js';
import type { StoredMedia } from './media-store.js';

const LANGUAGE_ORDER: readonly { code: LanguageCode; order: 1 | 2 | 3 | 4 }[] = [
  { code: 'ms', order: 1 }, { code: 'en', order: 2 }, { code: 'zh-CN', order: 3 }, { code: 'ta', order: 4 }
];

export type IngestionResult = Readonly<{
  accepted: boolean;
  reason?: 'out_of_scope' | 'self_echo' | 'unsupported' | 'duplicate';
  message: NormalizedInboundMessage;
  context?: AssembledContext;
  announcementId?: string;
}>;

export interface AnnouncementPipelineOptions {
  contextMaxMessages: number;
  contextWindowSeconds: number;
  destinationGroups: Readonly<Record<LanguageCode, string>>;
  sources: SourceMessageRepository;
  announcements: AnnouncementRepository;
  deliveryJobs: DeliveryJobRepository;
  database: DatabaseClient;
  translations?: TranslationRepository;
  aiProcessor?: AiProcessor;
  deliveryQueue?: DeliveryQueue;
  onTracer?: (announcementId: string, tracer: PipelineTracer) => void;
}

export class AnnouncementPipeline {
  private readonly context: ContextAssembler;
  private readonly translations: TranslationRepository;

  constructor(private readonly options: AnnouncementPipelineOptions) {
    this.context = new ContextAssembler(options.sources, options.contextMaxMessages, options.contextWindowSeconds);
    this.translations = options.translations ?? new TranslationRepository(options.database);
  }

  async recoverInterrupted(olderThanIso: string): Promise<number> {
    if (!this.options.aiProcessor || !this.options.deliveryQueue) return 0;
    let recovered = 0;
    for (const announcement of this.options.announcements.findInterrupted(olderThanIso)) {
      const source = this.options.sources.findById(announcement.primarySourceMessageId);
      if (!source || source.messageKind === 'IMAGE_ONLY') {
        this.options.announcements.updateOutcome(announcement.id, {
          classification: 'announcement',
          evaluationScore: announcement.evaluationScore,
          status: 'held_validation_failed'
        });
        continue;
      }
      const tracer = new PipelineTracer({
        messageId: source.messageId,
        waSourceSentTimestampMs: source.timestampMs
      });
      let aiResult;
      try {
        aiResult = await this.options.aiProcessor.process({
          id: announcement.id,
          type: source.messageKind === 'IMAGE_CAPTION' ? 'TEXT CAPTION FROM IMAGE' : 'TEXT-MESSAGE',
          content: source.textContent ?? '',
          sourceText: source.textContent ?? '',
          announcementId: announcement.id,
          tracer
        });
      } catch (error) {
        this.options.announcements.updateOutcome(announcement.id, {
          classification: 'announcement',
          evaluationScore: announcement.evaluationScore,
          status: 'held_validation_failed'
        });
        console.error('[AI_RECOVERY_FAILED]', {
          announcementId: announcement.id,
          errorCode: error instanceof Error ? error.name : 'AI_RECOVERY_ERROR'
        });
        continue;
      }
      if (aiResult.status === 'ignored') {
        this.options.announcements.updateOutcome(announcement.id, {
          classification: 'not_announcement',
          evaluationScore: aiResult.response.score,
          status: 'ignored',
          rawAiResponseJson: JSON.stringify(aiResult.response)
        });
        recovered += 1;
        continue;
      }
      if (aiResult.status === 'held_validation_failed' || !aiResult.validation?.valid) {
        this.options.announcements.updateOutcome(announcement.id, {
          classification: 'announcement',
          evaluationScore: aiResult.response.score,
          status: 'held_validation_failed',
          rawAiResponseJson: JSON.stringify(aiResult.response)
        });
        this.persistFailedTranslations(announcement.id, aiResult.response, aiResult.validation?.errors ?? []);
        recovered += 1;
        continue;
      }
      const fields = {
        en: aiResult.response.English,
        ms: aiResult.response.Malay,
        ta: aiResult.response.Tamil,
        'zh-CN': aiResult.response.Mandarin
      } as const;
      this.options.deliveryQueue.persistAnnouncement({
        announcement: {
          id: announcement.id,
          primarySourceMessageId: source.id,
          sourceTimestampMs: source.timestampMs,
          classification: 'announcement',
          evaluationScore: aiResult.response.score,
          status: 'processing',
          payloadType: announcement.payloadType,
          mediaLocalPath: source.mediaLocalPath,
          mediaMimeType: source.mediaMimeType,
          rawAiResponseJson: JSON.stringify(aiResult.response)
        },
        sources: [{ sourceMessageId: source.id, role: 'primary' }],
        translations: (Object.entries(fields) as Array<[LanguageCode, string | null]>).map(([languageCode, content]) => {
          if (!content) throw new Error(`AI recovery response did not contain ${languageCode}`);
          return { id: newId(), languageCode, content, validationStatus: 'passed' as const };
        }),
        mediaLocalPath: source.mediaLocalPath,
        mediaMimeType: source.mediaMimeType,
        tracer
      });
      this.options.onTracer?.(announcement.id, tracer);
      recovered += 1;
    }
    return recovered;
  }

  async process(
    message: NormalizedInboundMessage,
    gate: Extract<GateResult, { accepted: true }>
  ): Promise<IngestionResult> {
    const tracer = message.tracer ?? new PipelineTracer({
      messageId: message.messageId,
      waSourceSentTimestampMs: message.timestampMs
    });
    const context = this.context.assemble(message, gate.source, tracer);
    if (message.kind !== 'IMAGE_ONLY') {
      if (!this.options.aiProcessor || !this.options.deliveryQueue) {
        return { accepted: true, message, context };
      }
      const payloadType = message.kind === 'TEXT' || message.kind === 'IMAGE_CAPTION'
        ? message.kind
        : (() => { throw new Error(`Unsupported message kind: ${message.kind}`); })();
      const announcementId = deterministicId('announcement', gate.source.id);
      this.createProcessingAnnouncement(
        announcementId,
        gate.source,
        message,
        payloadType,
        context,
        gate.media
      );
      let aiResult;
      try {
        aiResult = await this.options.aiProcessor.process({
          id: announcementId,
          type: payloadType === 'IMAGE_CAPTION' ? 'TEXT CAPTION FROM IMAGE' : 'TEXT-MESSAGE',
          content: message.text ?? '',
          sourceText: message.text ?? '',
          otherAttributes: this.contextForAi(context),
          announcementId,
          tracer
        });
      } catch {
        this.options.announcements.updateOutcome(announcementId, {
          classification: 'announcement',
          evaluationScore: 0,
          status: 'held_validation_failed'
        });
        this.options.onTracer?.(announcementId, tracer);
        return { accepted: true, message, context, announcementId };
      }
      if (aiResult.status === 'ignored') {
        this.options.announcements.updateOutcome(announcementId, {
          classification: 'not_announcement',
          evaluationScore: aiResult.response.score,
          status: 'ignored',
          rawAiResponseJson: JSON.stringify(aiResult.response)
        });
        this.options.onTracer?.(announcementId, tracer);
        return { accepted: true, message, context, announcementId };
      }
      if (aiResult.status === 'held_validation_failed' || !aiResult.validation?.valid) {
        this.options.announcements.updateOutcome(announcementId, {
          classification: 'announcement',
          evaluationScore: aiResult.response.score,
          status: 'held_validation_failed',
          rawAiResponseJson: JSON.stringify(aiResult.response)
        });
        this.persistFailedTranslations(announcementId, aiResult.response, aiResult.validation?.errors ?? []);
        this.options.onTracer?.(announcementId, tracer);
        return { accepted: true, message, context, announcementId };
      }
      const fields = {
        en: aiResult.response.English,
        ms: aiResult.response.Malay,
        ta: aiResult.response.Tamil,
        'zh-CN': aiResult.response.Mandarin
      } as const;
      const mediaLocalPath = gate.media?.localPath ?? null;
      const queued = this.options.deliveryQueue.persistAnnouncement({
        announcement: {
          id: announcementId,
          primarySourceMessageId: gate.source.id,
          sourceTimestampMs: message.timestampMs,
          classification: 'announcement',
          evaluationScore: aiResult.response.score,
          status: 'processing',
          payloadType,
          mediaLocalPath,
          mediaMimeType: gate.media?.mimeType ?? message.media?.mimeType ?? null,
          rawAiResponseJson: JSON.stringify(aiResult.response)
        },
        sources: [...new Set(context.sourceMessageIds)].map((sourceMessageId) => ({
          sourceMessageId,
          role: sourceMessageId === gate.source.id ? 'primary' as const : 'window_context' as const
        })),
        translations: (Object.entries(fields) as Array<[LanguageCode, string | null]>).map(([languageCode, content]) => {
          if (!content) throw new Error(`AI response did not contain translation for ${languageCode}`);
          return {
            id: newId(),
            languageCode,
            content,
            validationStatus: 'passed' as const
          };
        }),
        mediaLocalPath,
        mediaMimeType: gate.media?.mimeType ?? message.media?.mimeType ?? null,
        tracer
      });
      this.options.onTracer?.(queued.announcementId, tracer);
      return { accepted: true, message, context, announcementId: queued.announcementId };
    }

    if (!gate.media?.localPath) throw new Error(`Image-only message ${message.messageId} was not persisted`);
    const announcementId = this.createPassthrough(gate.source, message, gate.media, tracer);
    this.options.onTracer?.(announcementId, tracer);
    return { accepted: true, message, context, announcementId };
  }

  private createProcessingAnnouncement(
    announcementId: string,
    source: SourceMessage,
    message: NormalizedInboundMessage,
    payloadType: 'TEXT' | 'IMAGE_CAPTION',
    context: AssembledContext,
    media: StoredMedia | null
  ): void {
    const quotedId = context.quoted && 'id' in context.quoted ? context.quoted.id : null;
    const sources = [...new Set(context.sourceMessageIds)].map(sourceMessageId => ({
      sourceMessageId,
      role: sourceMessageId === source.id
        ? 'primary' as const
        : sourceMessageId === quotedId
          ? 'quoted' as const
          : 'window_context' as const
    }));
    this.options.announcements.createWithSources({
      id: announcementId,
      primarySourceMessageId: source.id,
      sourceTimestampMs: message.timestampMs,
      classification: 'announcement',
      evaluationScore: payloadType === 'IMAGE_CAPTION' ? 10 : 0,
      status: 'processing',
      payloadType,
      mediaLocalPath: media?.localPath ?? null,
      mediaMimeType: media?.mimeType ?? message.media?.mimeType ?? null
    }, sources);
  }

  private persistFailedTranslations(
    announcementId: string,
    response: { English: string | null; Malay: string | null; Tamil: string | null; Mandarin: string | null },
    errors: readonly string[]
  ): void {
    const fields = {
      en: response.English,
      ms: response.Malay,
      ta: response.Tamil,
      'zh-CN': response.Mandarin
    } as const;
    for (const [languageCode, content] of Object.entries(fields) as Array<[LanguageCode, string | null]>) {
      if (content !== null) {
        this.translations.insert({
          id: newId(),
          announcementId,
          languageCode,
          content,
          validationStatus: 'failed',
          validationErrorsJson: JSON.stringify(errors)
        });
      }
    }
  }

  private contextForAi(context: AssembledContext): string {
    const related = [
      context.quoted && 'textContent' in context.quoted
        ? context.quoted.textContent
        : context.quoted && 'text' in context.quoted ? context.quoted.text : null,
      ...context.recent.map(source => source.textContent)
    ].filter((value): value is string => Boolean(value));
    return related.length > 0 ? `Related context:\n${related.join('\n')}` : '';
  }

  private createPassthrough(
    source: SourceMessage,
    message: NormalizedInboundMessage,
    media: StoredMedia,
    tracer: PipelineTracer
  ): string {
    const announcementId = deterministicId('announcement', source.id);
    tracer.startCheckpoint('CP07_QUEUE_PERSIST');
    const announcement = this.options.database.transaction(() => {
      const created = this.options.announcements.createWithSources({
        id: announcementId, primarySourceMessageId: source.id, sourceTimestampMs: message.timestampMs,
        classification: 'announcement', evaluationScore: 10, status: 'queued', payloadType: 'IMAGE_ONLY',
        mediaLocalPath: media.localPath, mediaMimeType: message.media?.mimeType ?? 'application/octet-stream'
      }, [{ sourceMessageId: source.id, role: 'primary' }]);
      this.options.deliveryJobs.insertAtomic(LANGUAGE_ORDER.map(({ code, order }) => ({
        id: newId(), announcementId, announcementSeq: created.announcementSeq, sourceTimestampMs: message.timestampMs,
        languageCode: code, languageOrder: order, targetGroupJid: this.options.destinationGroups[code],
        payloadType: 'IMAGE_ONLY', mediaLocalPath: media.localPath,
        mediaMimeType: message.media?.mimeType ?? 'application/octet-stream',
        idempotencyKey: `${announcementId}:${code}:${this.options.destinationGroups[code]}`
      })));
      return created.id;
    });
    tracer.endCheckpoint('CP07_QUEUE_PERSIST', { jobs: 4, announcementId });
    return announcement;
  }
}
