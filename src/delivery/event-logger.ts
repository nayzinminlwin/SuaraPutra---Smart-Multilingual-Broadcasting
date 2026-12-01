import type { EventLogRepository } from '../database/repositories/event-log.repo.js';
import type { DeliveryJob, EventLevel } from '../shared/types.js';
import type { RetryDecision } from './retry-policy.js';
import { silentLogger, type AppLogger } from '../observability/logger.js';

export class DeliveryEventLogger {
  constructor(
    private readonly events: Pick<EventLogRepository, 'append'>,
    private readonly logger: AppLogger = silentLogger
  ) {}

  logJobClaimed(job: DeliveryJob, workerId: string): void {
    this.events.append({
      eventType: 'DELIVERY_QUEUE_CLAIMED',
      relatedEntityType: 'delivery_job',
      relatedEntityId: job.id,
      level: 'DEBUG',
      details: {
        workerId,
        targetGroupJid: job.targetGroupJid,
        announcementSeq: job.announcementSeq,
        languageOrder: job.languageOrder
      }
    });
  }

  logJobStateChanged(
    jobId: string,
    from: string,
    to: string,
    level: EventLevel,
    details: Readonly<Record<string, unknown>> = {}
  ): void {
    this.events.append({
      eventType: 'DELIVERY_JOB_STATE_CHANGED',
      relatedEntityType: 'delivery_job',
      relatedEntityId: jobId,
      level,
      details: { from, to, ...details }
    });
  }

  logRetryDecision(job: DeliveryJob, decision: RetryDecision, attemptId?: string): void {
    this.events.append({
      eventType: 'DELIVERY_RETRY_DECISION',
      relatedEntityType: 'delivery_job',
      relatedEntityId: job.id,
      level: decision.status === 'retry_wait' ? 'INFO' : 'WARN',
      details: {
        attemptId: attemptId ?? null,
        attemptNumber: job.attempts,
        maxAttempts: job.maxAttempts,
        decision: decision.status,
        errorCode: decision.code,
        ...(decision.backoffMs === undefined ? {} : { backoffMs: decision.backoffMs })
      }
    });
  }

  logAttemptStarted(jobId: string, attemptId: string, attemptNumber: number): void {
    this.events.append({
      eventType: 'DELIVERY_ATTEMPT_STARTED',
      relatedEntityType: 'delivery_job',
      relatedEntityId: jobId,
      level: 'DEBUG',
      details: { attemptId, attemptNumber }
    });
  }

  logAttemptSent(jobId: string, attemptId: string, outgoingMessageId: string): void {
    this.events.append({
      eventType: 'DELIVERY_ATTEMPT_SENT',
      relatedEntityType: 'delivery_job',
      relatedEntityId: jobId,
      level: 'INFO',
      details: { attemptId, outgoingMessageId }
    });
  }

  logAttemptFailed(
    jobId: string,
    attemptId: string,
    failureKind: 'transient' | 'permanent' | 'invalid',
    errorCode: string
  ): void {
    this.events.append({
      eventType: 'DELIVERY_ATTEMPT_FAILED',
      relatedEntityType: 'delivery_job',
      relatedEntityId: jobId,
      level: 'WARN',
      details: { attemptId, failureKind, errorCode }
    });
  }

  logAttemptUncertain(jobId: string, attemptId: string, errorCode: string): void {
    this.events.append({
      eventType: 'DELIVERY_ATTEMPT_UNCERTAIN',
      relatedEntityType: 'delivery_job',
      relatedEntityId: jobId,
      level: 'CRITICAL',
      details: { attemptId, errorCode, automaticRetry: false }
    });
  }

  logRecoveredAttemptsUncertain(jobId: string, errorCode: string, recoveredAttempts: number): void {
    this.events.append({
      eventType: 'DELIVERY_ATTEMPT_UNCERTAIN',
      relatedEntityType: 'delivery_job',
      relatedEntityId: jobId,
      level: 'CRITICAL',
      details: { errorCode, automaticRetry: false, recoveredAttempts }
    });
  }

  logAnnouncementStateChanged(
    announcementId: string,
    status: 'completed' | 'partial_failure',
    deliveryJobs: number
  ): void {
    this.events.append({
      eventType: 'ANNOUNCEMENT_STATE_CHANGED',
      relatedEntityType: 'announcement',
      relatedEntityId: announcementId,
      level: status === 'completed' ? 'INFO' : 'WARN',
      details: { status, deliveryJobs }
    });
  }

  logLeaseRecovery(recovered: number): void {
    this.events.append({
      eventType: 'DELIVERY_LEASE_RECOVERY',
      level: recovered > 0 ? 'CRITICAL' : 'DEBUG',
      details: {
        recovered,
        outcome: recovered > 0 ? 'uncertain' : 'none',
        automaticRetry: false
      }
    });
  }

  logPostSendPersistenceFailure(
    jobId: string,
    attemptId: string,
    outgoingMessageId: string,
    error: unknown
  ): void {
    const errorCode = error instanceof Error ? error.name : 'POST_SEND_PERSISTENCE_ERROR';
    this.logger.error({
      jobId,
      attemptId,
      outgoingMessageId,
      errorCode
    }, 'Delivery send succeeded but persistence failed');
    try {
      this.events.append({
        eventType: 'DELIVERY_POST_SEND_PERSISTENCE_FAILED',
        relatedEntityType: 'delivery_job',
        relatedEntityId: jobId,
        level: 'CRITICAL',
        details: {
          attemptId,
          outgoingMessageId,
          errorCode,
          automaticRetry: false
        }
      });
    } catch (eventError) {
      this.logger.error({
        jobId,
        attemptId,
        errorCode: eventError instanceof Error ? eventError.name : 'EVENT_LOG_ERROR'
      }, 'Failed to persist delivery post-send failure event');
    }
  }

  logRecoveryFailure(error: unknown): void {
    const errorCode = error instanceof Error ? error.name : 'RECOVERY_ERROR';
    this.logger.error({ errorCode }, 'Delivery recovery failed');
    this.events.append({
      eventType: 'DELIVERY_RECOVERY_FAILED',
      level: 'CRITICAL',
      details: { errorCode }
    });
  }
}
