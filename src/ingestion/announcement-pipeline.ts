import { constants } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { deterministicId, newId } from '../shared/crypto.js';
import type { LanguageCode } from '../config/groups.js';
import type { AnnouncementReadyPayload } from '../shared/announcement-ready.js';
import type { DatabaseClient } from '../database/client.js';
import { AnnouncementRepository } from '../database/repositories/announcement.repo.js';
import { SourceMessageRepository } from '../database/repositories/source-message.repo.js';
import { TranslationRepository } from '../database/repositories/translation.repo.js';
import type { SourceMessage } from '../shared/types.js';
import type { NormalizedInboundMessage } from '../whatsapp/adapter.js';
import { PipelineTracer } from '../observability/telemetry.js';
import { ContextAssembler, type AssembledContext } from './context-assembler.js';
import type { GateResult } from './gatekeeper.js';
import type { AiProcessor } from '../ai/ai-processor.js';
import type { StoredMedia } from './media-store.js';
import { silentLogger, type AppLogger } from '../observability/logger.js';
import { LANGUAGE_ORDER } from '../config/languages.js';

export type IngestionResult = Readonly<{
  accepted: boolean;
  reason?: 'out_of_scope' | 'self_echo' | 'unsupported' | 'duplicate' | 'queue_full' | 'shutting_down';
  message: NormalizedInboundMessage;
  context?: AssembledContext;
  announcementId?: string;
}>;

export interface AnnouncementPipelineOptions {
  contextMaxMessages: number;
  contextWindowSeconds: number;
  sources: SourceMessageRepository;
  announcements: AnnouncementRepository;
  database: DatabaseClient;
  translations?: TranslationRepository;
  aiProcessor?: AiProcessor;
  mediaFileCheck?: (path: string) => Promise<boolean>;
  onAnnouncementReady: (announcement: AnnouncementReadyPayload) => void;
  onTracer?: (announcementId: string, tracer: PipelineTracer) => void;
  logger?: AppLogger;
}

export class AnnouncementPipeline {
  private readonly context: ContextAssembler;
  private readonly translations: TranslationRepository;

  constructor(private readonly options: AnnouncementPipelineOptions) {
    this.context = new ContextAssembler(
      options.sources,
      options.contextMaxMessages,
      options.contextWindowSeconds,
      options.logger
    );
    this.translations = options.translations ?? new TranslationRepository(options.database);
  }

  async recoverInterrupted(olderThanIso: string): Promise<number> {
    let recovered = 0;
    for (const announcement of this.options.announcements.findInterrupted(olderThanIso)) {
      const source = this.options.sources.findById(announcement.primarySourceMessageId);
      if (!source) {
        this.options.announcements.updateOutcome(announcement.id, {
          classification: 'announcement',
          evaluationScore: announcement.evaluationScore,
          status: 'held_validation_failed'
        });
        (this.options.logger ?? silentLogger).warn({
          announcementId: announcement.id,
          errorCode: 'RECOVERY_SOURCE_MISSING'
        }, 'Interrupted announcement source is missing');
        continue;
      }
      const tracer = new PipelineTracer({
        messageId: source.messageId,
        waSourceSentTimestampMs: source.timestampMs,
        logger: this.options.logger
      });
      let recoveredMediaMimeType = source.mediaMimeType;
      if (source.messageKind === 'IMAGE_ONLY' || source.messageKind === 'IMAGE_CAPTION') {
        const mediaLocalPath = source.mediaLocalPath;
        let mediaAvailable = false;
        let mediaErrorCode = 'MEDIA_FILE_UNAVAILABLE';
        if (mediaLocalPath) {
          try {
            mediaAvailable = await (this.options.mediaFileCheck ?? isAvailableMediaFile)(mediaLocalPath);
          } catch (error) {
            mediaErrorCode = mediaFileCheckErrorCode(error);
          }
        }
        if (!mediaAvailable) {
          this.options.announcements.updateOutcome(announcement.id, {
            classification: 'announcement',
            evaluationScore: announcement.evaluationScore,
            status: 'held_validation_failed'
          });
          (this.options.logger ?? silentLogger).warn({
            announcementId: announcement.id,
            errorCode: mediaErrorCode
          }, 'Interrupted image announcement media is unavailable');
          continue;
        }
        recoveredMediaMimeType ??= 'application/octet-stream';
        if (source.messageKind === 'IMAGE_ONLY') {
          this.options.onAnnouncementReady({
            announcement: {
              id: announcement.id,
              primarySourceMessageId: source.id,
              sourceTimestampMs: source.timestampMs,
              classification: 'announcement',
              evaluationScore: 10,
              status: 'processing',
              payloadType: 'IMAGE_ONLY',
              mediaLocalPath,
              mediaMimeType: recoveredMediaMimeType
            },
            sources: [{ sourceMessageId: source.id, role: 'primary' }],
            translations: [],
            mediaLocalPath,
            mediaMimeType: recoveredMediaMimeType,
            tracer
          });
          this.options.onTracer?.(announcement.id, tracer);
          recovered += 1;
          continue;
        }
      }
      if (!this.options.aiProcessor) continue;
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
        this.logAiFailure(announcement.id, tracer, error, 'Interrupted announcement AI recovery failed');
        this.options.announcements.updateOutcome(announcement.id, {
          classification: 'announcement',
          evaluationScore: announcement.evaluationScore,
          status: 'held_validation_failed'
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
      this.options.onAnnouncementReady({
        announcement: {
          id: announcement.id,
          primarySourceMessageId: source.id,
          sourceTimestampMs: source.timestampMs,
          classification: 'announcement',
          evaluationScore: aiResult.response.score,
          status: 'processing',
          payloadType: announcement.payloadType,
          mediaLocalPath: source.mediaLocalPath,
          mediaMimeType: recoveredMediaMimeType,
          rawAiResponseJson: JSON.stringify(aiResult.response)
        },
        sources: [{ sourceMessageId: source.id, role: 'primary' }],
        translations: LANGUAGE_ORDER.map(({ code: languageCode }) => {
          const content = fields[languageCode];
          if (!content) throw new Error(`AI recovery response did not contain ${languageCode}`);
          return { id: newId(), languageCode, content, validationStatus: 'passed' as const };
        }),
        mediaLocalPath: source.mediaLocalPath,
        mediaMimeType: recoveredMediaMimeType,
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
      waSourceSentTimestampMs: message.timestampMs,
      logger: this.options.logger
    });
    const context = this.context.assemble(message, gate.source, tracer);
    if (message.kind !== 'IMAGE_ONLY') {
      if (!this.options.aiProcessor) {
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
      } catch (error) {
        this.logAiFailure(announcementId, tracer, error, 'Announcement AI processing failed; holding announcement');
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
      this.options.onAnnouncementReady({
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
        translations: LANGUAGE_ORDER.map(({ code: languageCode }) => {
          const content = fields[languageCode];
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
      this.options.onTracer?.(announcementId, tracer);
      return { accepted: true, message, context, announcementId };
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
    const mediaMimeType = message.media?.mimeType ?? 'application/octet-stream';
    this.options.onAnnouncementReady({
      announcement: {
        id: announcementId,
        primarySourceMessageId: source.id,
        sourceTimestampMs: message.timestampMs,
        classification: 'announcement',
        evaluationScore: 10,
        status: 'processing',
        payloadType: 'IMAGE_ONLY',
        mediaLocalPath: media.localPath,
        mediaMimeType
      },
      sources: [{ sourceMessageId: source.id, role: 'primary' }],
      translations: [],
      mediaLocalPath: media.localPath,
      mediaMimeType,
      tracer
    });
    return announcementId;
  }

  private logAiFailure(
    announcementId: string,
    tracer: PipelineTracer,
    error: unknown,
    message: string
  ): void {
    const errorName = error instanceof Error ? error.name : '';
    const errorCode = /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(errorName)
      ? errorName
      : 'AI_PROCESSING_ERROR';
    (this.options.logger ?? silentLogger).error({
      traceId: tracer.traceId,
      announcementId,
      errorCode
    }, message);
  }
}

async function isAvailableMediaFile(path: string): Promise<boolean> {
  const file = await stat(path);
  if (!file.isFile() || file.size <= 0) return false;

  const handle = await open(path, constants.O_RDONLY);
  await handle.close();
  return true;
}

function mediaFileCheckErrorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    if (error.code === 'ENOENT') return 'MEDIA_FILE_UNAVAILABLE';
    if (error.code === 'EACCES' || error.code === 'EPERM') return 'MEDIA_FILE_UNREADABLE';
  }
  return 'MEDIA_FILE_CHECK_FAILED';
}
