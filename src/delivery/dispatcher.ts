import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import type { IWhatsAppAdapter, OutboundMessagePayload } from '../whatsapp/adapter.js';
import type { DeliveryJob } from '../shared/types.js';
import type { PipelineTracer } from '../observability/telemetry.js';
import { DeliveryValidationError } from '../shared/errors.js';
import { WhatsAppAmbiguousTimeoutError, WhatsAppPermanentError, WhatsAppTransientError } from '../whatsapp/errors.js';
import { RetryPolicy } from './retry-policy.js';
import { DeliveryQueue } from './queue.js';
import type { DeliveryAttemptTracker } from './attempt-tracker.js';
import type { DeliveryEventLogger } from './event-logger.js';
import { silentLogger, type AppLogger } from '../observability/logger.js';

type MediaCacheEntry = { path: string; buffer: Buffer };

export interface DispatcherOptions {
  adapter: IWhatsAppAdapter;
  queue: DeliveryQueue;
  attemptTracker: DeliveryAttemptTracker;
  eventLogger: DeliveryEventLogger;
  pacingMs?: number;
  killSwitch?: boolean;
  retryPolicy?: RetryPolicy;
  readMedia?: (path: string) => Promise<Buffer>;
  tracerForJob?: (job: DeliveryJob) => PipelineTracer | undefined;
  logger?: AppLogger;
}

export class DeliveryDispatcher {
  private readonly pacingMs: number;
  private readonly readMedia: (path: string) => Promise<Buffer>;
  private readonly retryPolicy: RetryPolicy;
  private readonly mediaCache = new Map<string, MediaCacheEntry>();
  private lastDispatchAt = 0;
  private activeDispatchPromise: Promise<'paused' | 'idle' | 'sent' | 'failed' | 'uncertain'> | null = null;
  private stopping = false;

  constructor(private readonly options: DispatcherOptions) {
    this.pacingMs = options.pacingMs ?? 1500;
    this.readMedia = options.readMedia ?? readFile;
    this.retryPolicy = options.retryPolicy ?? new RetryPolicy();
  }

  async dispatchOnce(): Promise<'paused' | 'idle' | 'sent' | 'failed' | 'uncertain'> {
    if (this.stopping) return 'idle';
    if (this.activeDispatchPromise) return this.activeDispatchPromise;
    const dispatchPromise = this.dispatchNext();
    this.activeDispatchPromise = dispatchPromise;
    try {
      return await dispatchPromise;
    } finally {
      if (this.activeDispatchPromise === dispatchPromise) this.activeDispatchPromise = null;
    }
  }

  async stopAndDrain(timeoutMs: number): Promise<boolean> {
    // This dispatcher is permanently stopped; create a new instance to resume dispatching.
    this.stopping = true;
    const active = this.activeDispatchPromise;
    if (!active) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const drained = await Promise.race([
        active.then(() => true, () => true),
        new Promise<boolean>(resolve => {
          timer = setTimeout(() => resolve(false), timeoutMs);
          timer.unref?.();
        })
      ]);
      return drained;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async dispatchNext(): Promise<'paused' | 'idle' | 'sent' | 'failed' | 'uncertain'> {
    if (this.options.killSwitch) return 'paused';
    const job = this.options.queue.claimNext(`dispatcher-${randomUUID()}`);
    if (!job) return 'idle';

    const tracer = this.options.tracerForJob?.(job);
    let attempt: { id: string; deliveryJobId: string; attemptNumber: number } | null = null;
    const dispatchCheckpoint = `CP09_DISPATCH_${job.languageCode}`;
    let acknowledgedAtIso: string | null = null;
    let sendAcknowledged = false;
    let outgoingMessageId: string | null = null;
    try {
      attempt = this.options.attemptTracker.startAttempt(job.id);
      tracer?.startCheckpoint('CP08_MSG_RECONSTRUCT');
      const reconstructed = await this.reconstruct(job);
      const payload = reconstructed.payload;
      tracer?.endCheckpoint('CP08_MSG_RECONSTRUCT', {
        mediaCache: reconstructed.mediaCache
      });
      await this.pace();
      const dispatchStarted = process.hrtime.bigint();
      tracer?.startCheckpoint(dispatchCheckpoint);
      const result = await this.options.adapter.sendMessage(job.targetGroupJid, payload);
      sendAcknowledged = true;
      outgoingMessageId = result.outgoingMessageId;
      const durationUs = Number((process.hrtime.bigint() - dispatchStarted) / 1000n);
      tracer?.endCheckpoint(dispatchCheckpoint, { durationUs });
      this.options.attemptTracker.markAttemptSent(attempt.id, job.id, result.outgoingMessageId);
      if (job.languageOrder === 4) {
        this.mediaCache.delete(job.announcementId);
        acknowledgedAtIso = result.acknowledgedAtIso;
      }
    } catch (error) {
      if (sendAcknowledged && attempt) {
        this.options.eventLogger.logPostSendPersistenceFailure(
          job.id,
          attempt.id,
          outgoingMessageId ?? 'unknown',
          error
        );
        if (job.languageOrder === 4) this.mediaCache.delete(job.announcementId);
        return 'uncertain';
      }
      const errorCode = error instanceof Error ? error.name : 'DELIVERY_ERROR';
      tracer?.recordCheckpointFailure('CP08_MSG_RECONSTRUCT', errorCode, { jobId: job.id });
      tracer?.recordCheckpointFailure(dispatchCheckpoint, errorCode, { jobId: job.id });
      (this.options.logger ?? silentLogger).error({
        ...(tracer ? { traceId: tracer.traceId } : {}),
        jobId: job.id,
        errorCode
      }, 'Delivery dispatch failed');
      const decision = this.retryPolicy.decide(job, error);
      this.options.eventLogger.logRetryDecision(job, decision, attempt?.id);
      if (decision.status === 'retry_wait') {
        tracer?.logRetryOrWarning(
          'CP09_DISPATCH',
          job.attempts,
          job.maxAttempts,
          decision.code,
          decision.backoffMs ?? 0
        );
      }
      if (!attempt) {
        this.options.queue.markFailure(
          job.id,
          decision.status,
          decision.code,
          decision.message,
          decision.nextAttemptAt
        );
      } else if (decision.status === 'uncertain') {
        this.options.attemptTracker.markAttemptUncertainAndJobUncertain(
          attempt.id, job.id, decision.code, decision.message
        );
      } else {
        const failureKind = error instanceof WhatsAppTransientError
          ? 'transient'
          : error instanceof WhatsAppPermanentError
            ? 'permanent'
            : 'invalid';
        this.options.attemptTracker.markAttemptFailedAndJobFailure(
          attempt.id,
          job.id,
          decision.status,
          failureKind,
          decision.code,
          decision.message,
          decision.nextAttemptAt
        );
      }
      if (job.languageOrder === 4) this.mediaCache.delete(job.announcementId);
      return decision.status === 'uncertain' ? 'uncertain' : 'failed';
    }
    if (acknowledgedAtIso !== null) {
      try {
        tracer?.finalizeJourney(Date.parse(acknowledgedAtIso));
      } catch (error) {
        (this.options.logger ?? silentLogger).error({
          jobId: job.id,
          errorCode: error instanceof Error ? error.name : 'JOURNEY_FINALIZATION_ERROR'
        }, 'Delivery journey finalization failed');
        throw error;
      }
    }
    return 'sent';
  }

  async dispatchUntilIdle(maxJobs = Number.MAX_SAFE_INTEGER): Promise<number> {
    let dispatched = 0;
    while (dispatched < maxJobs) {
      const outcome = await this.dispatchOnce();
      if (outcome === 'idle' || outcome === 'paused') return dispatched;
      dispatched += 1;
    }
    return dispatched;
  }

  clearMediaCache(): void {
    this.mediaCache.clear();
  }

  private async reconstruct(job: DeliveryJob): Promise<{
    payload: OutboundMessagePayload;
    mediaCache: 'NOT_APPLICABLE' | 'DISK_READ' | 'RAM_HIT';
  }> {
    if (job.payloadType === 'TEXT') {
      const text = job.textContent;
      this.validateText(text, job.id);
      return { payload: { type: 'TEXT', text }, mediaCache: 'NOT_APPLICABLE' };
    }
    if (!job.mediaLocalPath || !job.mediaMimeType) {
      throw new Error(`Delivery job ${job.id} has incomplete media payload`);
    }
    if (job.textContent != null && job.textContent.trim().length > 0 && job.textContent.length > 4096) {
      throw new DeliveryValidationError(`Delivery job ${job.id} has invalid caption content`);
    }
    let entry = this.mediaCache.get(job.announcementId);
    const mediaCache = entry?.path === job.mediaLocalPath ? 'RAM_HIT' : 'DISK_READ';
    if (!entry || entry.path !== job.mediaLocalPath) {
      entry = { path: job.mediaLocalPath, buffer: await this.readMedia(job.mediaLocalPath) };
      this.mediaCache.set(job.announcementId, entry);
    }

    return {
      payload: {
        type: 'IMAGE',
        imageBuffer: entry.buffer,
        mimeType: job.mediaMimeType,
        ...(job.textContent?.trim() ? { caption: job.textContent } : {})
      },
      mediaCache
    };
  }

  private validateText(text: string | null | undefined, jobId: string): asserts text is string {
    if (!text || text.trim().length === 0 || text.length > 4096) {
      throw new DeliveryValidationError(`Delivery job ${jobId} has invalid text content`);
    }
  }

  private async pace(): Promise<void> {
    const delay = this.pacingMs - (Date.now() - this.lastDispatchAt);
    if (this.lastDispatchAt > 0 && delay > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
    }
    this.lastDispatchAt = Date.now();
  }
}

export { DeliveryDispatcher as Dispatcher };
