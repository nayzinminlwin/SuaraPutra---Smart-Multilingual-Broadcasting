import { TranslationResponseSchema, type TranslationResponse } from './schemas/translation.schema.js';
import {
  buildTranslationPrompt,
  TRANSLATION_SYSTEM_INSTRUCTIONS,
  type TranslationPromptInput
} from './prompts/translation.prompt.js';
import {
  InvalidModelOutputError,
  isTransientModelError,
  transientStatus,
  type IModelProvider,
  type ModelGenerateRequest,
  type ModelGenerateResult,
  type ModelTokenUsage
} from './model-provider.js';
import { TranslationValidator, type TranslationValidationResult } from '../validation/translation-validator.js';
import { PipelineTracer } from '../observability/telemetry.js';
import type { AnnouncementRepository } from '../database/repositories/announcement.repo.js';
import type { EventLogRepository } from '../database/repositories/event-log.repo.js';
import { normalizeWhatsAppText } from './whatsapp-format.js';
import { AiRequestRateLimiter } from './rate-limiter.js';
import { silentLogger, type AppLogger } from '../observability/logger.js';

export interface AiProcessInput extends TranslationPromptInput {
  sourceText?: string;
  traceId?: string;
  announcementId?: string;
  tracer?: PipelineTracer;
}

export type AiProcessStatus = 'ignored' | 'translated' | 'held_validation_failed';

export interface AiProcessResult {
  response: TranslationResponse;
  status: AiProcessStatus;
  validation: TranslationValidationResult | null;
  attempts: number;
  validationAttempts: number;
}

export type AiUsageLogger = AppLogger;

export interface AiProcessorOptions {
  provider: IModelProvider;
  validator?: TranslationValidator;
  scoreThreshold?: number;
  maxAttempts?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  jitterMs?: number;
  maxValidationRetries?: number;
  rateLimitRpm?: number;
  sleep?: (milliseconds: number) => Promise<void>;
  now?: () => number;
  random?: () => number;
  logger?: AppLogger;
  announcements?: AnnouncementRepository;
  eventLogs?: EventLogRepository;
}

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_BASE_BACKOFF_MS = 1000;
const DEFAULT_MAX_BACKOFF_MS = 30_000;
const DEFAULT_JITTER_MS = 250;
const DEFAULT_MAX_VALIDATION_RETRIES = 2;
const DEFAULT_RATE_LIMIT_RPM = 10;

export class AiProcessor {
  private readonly validator: TranslationValidator;
  private readonly scoreThreshold: number;
  private readonly maxAttempts: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly jitterMs: number;
  private readonly maxValidationRetries: number;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly random: () => number;
  private readonly rateLimiter: AiRequestRateLimiter;

  constructor(private readonly options: AiProcessorOptions) {
    this.validator = options.validator ?? new TranslationValidator(options.logger);
    this.scoreThreshold = options.scoreThreshold ?? 4;
    this.maxAttempts = positiveInteger(options.maxAttempts, DEFAULT_MAX_ATTEMPTS, 'maxAttempts');
    this.baseBackoffMs = nonNegativeInteger(options.baseBackoffMs, DEFAULT_BASE_BACKOFF_MS, 'baseBackoffMs');
    this.maxBackoffMs = nonNegativeInteger(options.maxBackoffMs, DEFAULT_MAX_BACKOFF_MS, 'maxBackoffMs');
    this.jitterMs = nonNegativeInteger(options.jitterMs, DEFAULT_JITTER_MS, 'jitterMs');
    this.maxValidationRetries = nonNegativeInteger(
      options.maxValidationRetries,
      DEFAULT_MAX_VALIDATION_RETRIES,
      'maxValidationRetries'
    );
    this.sleep = options.sleep ?? ((milliseconds) => new Promise(resolve => setTimeout(resolve, milliseconds)));
    this.random = options.random ?? Math.random;
    this.rateLimiter = new AiRequestRateLimiter(options.rateLimitRpm ?? DEFAULT_RATE_LIMIT_RPM, {
      now: options.now,
      sleep: this.sleep
    });
  }

  async process(input: AiProcessInput): Promise<AiProcessResult> {
    const tracer = input.tracer ?? new PipelineTracer({
      traceId: input.traceId,
      messageId: input.id,
      waSourceSentTimestampMs: Date.now(),
      logger: this.options.logger
    });
    const firstRequest = this.requestFor(input, buildTranslationPrompt(input));
    let generated: GeneratedResponse;
    try {
      generated = await this.generateWithRetry(firstRequest, tracer, input);
    } catch (error) {
      this.recordProviderFailure(input, error);
      throw error;
    }

    let response: TranslationResponse;
    try {
      response = this.normalizeResponse(generated.result.response);
      this.assertResponseContract(input, response);
    } catch (error) {
      this.recordProviderFailure(input, error);
      throw error;
    }

    let totalAttempts = generated.attempts;
    const shouldTranslate = input.type === 'TEXT CAPTION FROM IMAGE' || response.score >= this.scoreThreshold;
    if (!shouldTranslate) {
      this.logEvent('AI_IGNORED', input, { score: response.score });
      return { response, status: 'ignored', validation: null, attempts: totalAttempts, validationAttempts: 0 };
    }

    let validationAttempts = 1;
    let validation = this.validateSource(input, response, tracer);
    while (!validation.valid && validationAttempts <= this.maxValidationRetries) {
      (this.options.logger ?? silentLogger).warn({
        traceId: tracer.traceId,
        id: input.id,
        retry: validationAttempts,
        maxRetries: this.maxValidationRetries,
        errorCount: validation.errors.length
      }, 'Translation validation failed; requesting regeneration');
      const retryPrompt = buildTranslationPrompt({
        ...input,
        otherAttributes: [
          input.otherAttributes ?? '',
          `Previous validation errors: ${validation.errors.join('; ')}. Regenerate and preserve every source URL exactly.`
        ].filter(Boolean).join('\n')
      });
      let regenerated: GeneratedResponse;
      try {
        regenerated = await this.generateWithRetry(this.requestFor(input, retryPrompt, validation.errors), tracer, input);
      } catch (error) {
        this.recordProviderFailure(input, error);
        throw error;
      }
      totalAttempts += regenerated.attempts;
      let regeneratedResponse = regenerated.result.response;
      try {
        regeneratedResponse = this.normalizeResponse(regenerated.result.response);
        this.assertResponseContract(input, regeneratedResponse, true);
      } catch (error) {
        const contractErrors = [safeErrorName(error)];
        (this.options.logger ?? silentLogger).error({
          traceId: tracer.traceId,
          id: input.id,
          errorCode: contractErrors[0],
          errorCount: contractErrors.length
        }, 'AI response contract validation failed');
        this.markHeld(input, contractErrors.length, contractErrors[0]);
        return {
          response: regeneratedResponse,
          status: 'held_validation_failed',
          validation: { valid: false, errors: contractErrors, durationUs: 0 },
          attempts: totalAttempts,
          validationAttempts: validationAttempts + 1
        };
      }
      response = regeneratedResponse;
      validationAttempts += 1;
      validation = this.validateSource(input, response, tracer);
    }

    if (validation.valid) {
      this.logEvent('AI_TRANSLATED', input, {
        score: response.score,
        validationRetries: validationAttempts - 1
      });
      return {
        response,
        status: 'translated',
        validation,
        attempts: totalAttempts,
        validationAttempts
      };
    }

    (this.options.logger ?? silentLogger).error({
      traceId: tracer.traceId,
      id: input.id,
      errorCount: validation.errors.length
    }, 'AI translation validation failed');
    this.markHeld(input, validation.errors.length);
    return {
      response,
      status: 'held_validation_failed',
      validation,
      attempts: totalAttempts,
      validationAttempts
    };
  }

  private async generateWithRetry(
    request: ModelGenerateRequest,
    tracer: PipelineTracer,
    input: AiProcessInput
  ): Promise<GeneratedResponse> {
    let attempts = 0;
    while (attempts < this.maxAttempts) {
      attempts += 1;
      tracer.startCheckpoint('CP05_AI_PROCESS');
      try {
        await this.rateLimiter.waitForSlot();
      } catch (error) {
        tracer.endCheckpoint('CP05_AI_PROCESS', { attempt: attempts, failed: true, errorCode: 'RATE_LIMITER_ERROR' });
        throw error;
      }

      let result: ModelGenerateResult;
      try {
        result = await this.options.provider.generate(request);
      } catch (error) {
        if (error instanceof InvalidModelOutputError) {
          try {
            this.recordTokenUsage(input, error.usage, attempts);
          } catch (usageError) {
            tracer.endCheckpoint('CP05_AI_PROCESS', {
              attempt: attempts,
              failed: true,
              errorCode: 'TOKEN_USAGE_PERSISTENCE_ERROR'
            });
            throw usageError;
          }
        }
        const transient = isTransientModelError(error);
        tracer.endCheckpoint('CP05_AI_PROCESS', {
          attempt: attempts,
          failed: true,
          errorCode: transient ? 'TRANSIENT_PROVIDER_ERROR' : 'PROVIDER_ERROR'
        });
        if (!transient || attempts >= this.maxAttempts) {
          throw error;
        }
        const exponentialMs = Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** (attempts - 1));
        const randomValue = this.random();
        if (!Number.isFinite(randomValue) || randomValue < 0 || randomValue >= 1) {
          throw new RangeError('Retry random source must return a number in [0, 1)');
        }
        const backoffMs = exponentialMs + Math.floor(randomValue * (this.jitterMs + 1));
        (this.options.logger ?? silentLogger).warn({
          attempt: attempts,
          maxAttempts: this.maxAttempts,
          backoffMs,
          errorCode: safeErrorName(error),
          status: transientStatus(error)
        }, 'AI provider request will retry');
        await this.sleep(backoffMs);
        continue;
      }

      try {
        this.recordTokenUsage(input, result.usage, attempts);
      } catch (error) {
        tracer.endCheckpoint('CP05_AI_PROCESS', {
          attempt: attempts,
          failed: true,
          errorCode: 'TOKEN_USAGE_PERSISTENCE_ERROR'
        });
        throw error;
      }
      tracer.endCheckpoint('CP05_AI_PROCESS', { attempt: attempts });
      return { result, attempts };
    }
    throw new Error('AI provider retry loop terminated unexpectedly');
  }

  private requestFor(
    input: AiProcessInput,
    prompt: string,
    validationFeedback?: readonly string[]
  ): ModelGenerateRequest {
    return {
      systemInstruction: TRANSLATION_SYSTEM_INSTRUCTIONS,
      prompt,
      id: input.id,
      type: input.type,
      content: input.content,
      validationFeedback
    };
  }

  private normalizeResponse(response: TranslationResponse): TranslationResponse {
    const parsed = TranslationResponseSchema.safeParse(response);
    if (!parsed.success) throw new Error(`Invalid AI response: ${parsed.error.message}`);
    return {
      ...parsed.data,
      English: parsed.data.English === null ? null : normalizeWhatsAppText(parsed.data.English),
      Malay: parsed.data.Malay === null ? null : normalizeWhatsAppText(parsed.data.Malay),
      Tamil: parsed.data.Tamil === null ? null : normalizeWhatsAppText(parsed.data.Tamil),
      Mandarin: parsed.data.Mandarin === null ? null : normalizeWhatsAppText(parsed.data.Mandarin)
    };
  }

  private validateSource(
    input: AiProcessInput,
    response: TranslationResponse,
    tracer: PipelineTracer
  ): TranslationValidationResult {
    return this.validator.validate(
      normalizeWhatsAppText(input.sourceText ?? input.content),
      response,
      tracer
    );
  }

  private assertResponseContract(
    input: AiProcessInput,
    response: TranslationResponse,
    requireTranslation = false
  ): void {
    if (response.id !== input.id) {
      throw new Error(`AI response id mismatch: expected ${input.id}, received ${response.id}`);
    }
    if (input.type === 'TEXT CAPTION FROM IMAGE' && response.score !== 10) {
      throw new Error('Image caption response must have score 10.0');
    }
    if (requireTranslation && input.type === 'TEXT-MESSAGE' && response.score < this.scoreThreshold) {
      throw new Error('Regenerated TEXT-MESSAGE response fell below the worthiness threshold');
    }
    if (input.type === 'TEXT-MESSAGE' && response.score < this.scoreThreshold &&
      [response.English, response.Malay, response.Tamil, response.Mandarin].some(value => value !== null)) {
      throw new Error('Low-scoring TEXT-MESSAGE response must contain null language fields');
    }
    if (input.type === 'TEXT-MESSAGE' && response.score >= this.scoreThreshold &&
      [response.English, response.Malay, response.Tamil, response.Mandarin].some(value => value === null)) {
      throw new Error('Worthwhile TEXT-MESSAGE response must contain all language fields');
    }
  }

  private recordTokenUsage(input: AiProcessInput, usage: ModelTokenUsage | null, attempt: number): void {
    if (usage === null) return;
    const requestUsage = {
      promptTokenCount: usage.promptTokenCount,
      candidatesTokenCount: usage.candidatesTokenCount,
      totalTokenCount: usage.totalTokenCount
    };
    const relatedEntityType = input.announcementId ? 'announcement' : 'source_message';
    const relatedEntityId = input.announcementId ?? input.id;
    this.options.eventLogs?.appendAiTokenUsage({
      relatedEntityType,
      relatedEntityId,
      attempt,
      usage: requestUsage
    });
    this.options.logger?.info({
      eventType: 'AI_TOKEN_USAGE',
      relatedEntityType,
      relatedEntityId,
      attempt,
      ...requestUsage
    }, 'AI_TOKEN_USAGE');
  }

  private logEvent(eventType: string, input: AiProcessInput, details: Record<string, unknown>): void {
    this.options.eventLogs?.append({
      eventType,
      relatedEntityType: input.announcementId ? 'announcement' : 'source_message',
      relatedEntityId: input.announcementId ?? input.id,
      level: 'INFO',
      details
    });
  }

  private markHeld(
    input: AiProcessInput,
    errorCount: number,
    errorCode?: string,
    status?: number
  ): void {
    this.options.eventLogs?.append({
      eventType: 'AI_PROCESS_FAILED',
      relatedEntityType: input.announcementId ? 'announcement' : 'source_message',
      relatedEntityId: input.announcementId ?? input.id,
      level: 'ERROR',
      details: {
        errorCount,
        ...(errorCode === undefined ? {} : { errorCode }),
        ...(status === undefined ? {} : { status })
      }
    });
  }

  private recordProviderFailure(input: AiProcessInput, error: unknown): void {
    const errorCode = safeErrorName(error);
    const status = transientStatus(error);
    (this.options.logger ?? silentLogger).error({
      id: input.id,
      errorCode,
      status
    }, 'AI provider request failed');
    this.markHeld(input, 1, errorCode, status);
  }
}

interface GeneratedResponse {
  result: Awaited<ReturnType<IModelProvider['generate']>>;
  attempts: number;
}

function positiveInteger(value: number | undefined, defaultValue: number, name: string): number {
  const resolved = value ?? defaultValue;
  if (!Number.isInteger(resolved) || resolved < 1) {
    throw new RangeError(`${name} must be a positive integer`);
  }
  return resolved;
}

function nonNegativeInteger(value: number | undefined, defaultValue: number, name: string): number {
  const resolved = value ?? defaultValue;
  if (!Number.isInteger(resolved) || resolved < 0) {
    throw new RangeError(`${name} must be a non-negative integer`);
  }
  return resolved;
}

function safeErrorName(error: unknown): string {
  return error instanceof Error ? error.name : 'UnknownError';
}
