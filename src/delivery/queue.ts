import type { LanguageCode } from '../config/groups.js';
import type { AnnouncementReadyPayload } from '../shared/announcement-ready.js';
import type { DeliveryJob, DeliveryStatus } from '../shared/types.js';
import type { DatabaseClient } from '../database/client.js';
import { AnnouncementRepository } from '../database/repositories/announcement.repo.js';
import {
  DeliveryJobRepository,
  type FailedDeliveryJobSummary
} from '../database/repositories/delivery-job.repo.js';
import { TranslationRepository } from '../database/repositories/translation.repo.js';
import { MessageRouter } from '../routing/message-router.js';
import type { DeliveryAttemptTracker } from './attempt-tracker.js';
import type { DeliveryEventLogger } from './event-logger.js';
import { validateDeliveryTranslations } from './announcement-validator.js';
import {
  UncertainDeliveryOperations,
  type UncertainDeliveryResolution
} from './uncertain-delivery-operations.js';
import type { UncertainDeliveryJobSummary } from '../database/repositories/delivery-job.repo.js';

export type QueueAnnouncementInput = AnnouncementReadyPayload;

export type DeliveryQueueServices = Readonly<{
  eventLogger: DeliveryEventLogger;
  attemptTracker: DeliveryAttemptTracker;
}>;

export class DeliveryQueue {
  private readonly router: MessageRouter;
  private readonly uncertainDeliveryOperations: UncertainDeliveryOperations;

  constructor(
    private readonly database: DatabaseClient,
    private readonly announcements: AnnouncementRepository,
    private readonly translations: TranslationRepository,
    private readonly jobs: DeliveryJobRepository,
    destinations: Readonly<Record<LanguageCode, string>>,
    private readonly services: DeliveryQueueServices
  ) {
    this.router = new MessageRouter(destinations);
    this.uncertainDeliveryOperations = new UncertainDeliveryOperations(
      database,
      jobs,
      services.eventLogger,
      services.attemptTracker
    );
  }

  persistAnnouncement(input: QueueAnnouncementInput): { announcementId: string; jobs: DeliveryJob[] } {
    const tracer = input.tracer;
    tracer?.startCheckpoint('CP07_QUEUE_PERSIST');
    try {
      validateDeliveryTranslations(input.translations, input.announcement.payloadType);
      const result = this.database.transaction(() => {
        const existing = this.announcements.findById(input.announcement.id);
        const announcement = existing ?? this.announcements.createWithSources(
          { ...input.announcement, status: 'processing' },
          input.sources
        );
        if (existing) {
          this.announcements.updateOutcome(announcement.id, {
            classification: input.announcement.classification,
            evaluationScore: input.announcement.evaluationScore,
            status: 'processing',
            rawAiResponseJson: input.announcement.rawAiResponseJson
          });
        }
        for (const translation of input.translations) {
          this.translations.insert({ ...translation, announcementId: announcement.id });
        }
        const deliveryJobs = this.jobs.insertAtomic(this.router.createDeliveryJobs({
          announcementId: announcement.id,
          announcementSeq: announcement.announcementSeq,
          sourceTimestampMs: announcement.sourceTimestampMs,
          payloadType: announcement.payloadType,
          translations: input.translations.map(({ languageCode, content }) => ({ languageCode, content })),
          mediaLocalPath: input.mediaLocalPath ?? announcement.mediaLocalPath,
          mediaMimeType: input.mediaMimeType ?? announcement.mediaMimeType
        }));
        this.announcements.updateStatus(announcement.id, 'queued');
        return { announcementId: announcement.id, jobs: deliveryJobs };
      });
      tracer?.endCheckpoint('CP07_QUEUE_PERSIST', { jobs: result.jobs.length });
      return result;
    } catch (error) {
      if (tracer) {
        tracer.recordCheckpointFailure(
          'CP07_QUEUE_PERSIST',
          error instanceof Error ? error.name : 'QUEUE_PERSISTENCE_ERROR',
          {
            announcementId: input.announcement.id
          }
        );
      }
      throw error;
    }
  }

  claimNext(workerId: string, leaseSeconds = 45): DeliveryJob | null {
    const job = this.jobs.claimNext(workerId, leaseSeconds);
    if (job) this.services.eventLogger.logJobClaimed(job, workerId);
    return job;
  }

  listFailedJobs(limit: number): FailedDeliveryJobSummary[] {
    return this.jobs.listFailedJobs(limit);
  }

  listUncertainJobs(limit = 50): UncertainDeliveryJobSummary[] {
    return this.uncertainDeliveryOperations.list(limit);
  }

  requeue(jobId: string): DeliveryJob {
    return this.database.transaction(() => {
      const job = this.jobs.requeue(jobId);
      this.announcements.updateStatus(job.announcementId, 'queued');
      this.services.eventLogger.logJobStateChanged(
        jobId,
        'failed_permanent',
        'pending',
        'WARN',
        { resolution: 'manual_requeue' }
      );
      return job;
    });
  }

  markSent(jobId: string, outgoingMessageId: string): void {
    this.jobs.markSent(jobId, outgoingMessageId);
    this.services.eventLogger.logJobStateChanged(
      jobId,
      'sending',
      'sent',
      'INFO',
      { outgoingMessageId }
    );
  }

  markFailure(
    jobId: string,
    status: 'retry_wait' | 'uncertain' | 'failed_permanent',
    code: string,
    message: string,
    nextAttemptAt?: string
  ): void {
    this.jobs.markFailure(jobId, status, code, message, nextAttemptAt);
    this.services.eventLogger.logJobStateChanged(
      jobId,
      'sending',
      status,
      status === 'uncertain' || status === 'failed_permanent' ? 'WARN' : 'INFO',
      { errorCode: code }
    );
  }

  resolveUncertain(input: UncertainDeliveryResolution): DeliveryJob {
    return this.uncertainDeliveryOperations.resolve(input);
  }

  recoverOrphanedJobs(): number {
    const errorCode = 'LEASE_EXPIRED_CRASH';
    const errorMessage = 'Expired sending lease recovered without automatic resend';
    const recovered = this.database.transaction(() => {
      const expiredJobs = this.jobs.findExpiredSending();
      const count = this.jobs.recoverExpiredSending();
      for (const job of expiredJobs) {
        this.services.attemptTracker.markStartedAsUncertainForJob(
          job,
          errorCode,
          errorMessage
        );
      }
      return count;
    });
    this.services.eventLogger.logLeaseRecovery(recovered);
    return recovered;
  }
}
