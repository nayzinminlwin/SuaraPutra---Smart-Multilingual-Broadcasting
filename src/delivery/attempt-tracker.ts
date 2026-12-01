import { randomUUID } from 'node:crypto';
import type { DatabaseClient } from '../database/client.js';
import type { DeliveryAttemptRepository } from '../database/repositories/delivery-attempt.repo.js';
import type { DeliveryJobRepository } from '../database/repositories/delivery-job.repo.js';
import type { DeliveryJob } from '../shared/types.js';
import type { DeliveryEventLogger } from './event-logger.js';
import type { AnnouncementReconciler } from './reconciler.js';

export class DeliveryAttemptTracker {
  constructor(
    private readonly database: DatabaseClient,
    private readonly attempts: DeliveryAttemptRepository,
    private readonly jobs: DeliveryJobRepository,
    private readonly events: DeliveryEventLogger,
    private readonly reconciler: AnnouncementReconciler
  ) {}

  startAttempt(jobId: string): { id: string; deliveryJobId: string; attemptNumber: number } {
    const attempt = this.attempts.start({
      id: randomUUID(),
      deliveryJobId: jobId
    });
    this.events.logAttemptStarted(jobId, attempt.id, attempt.attemptNumber);
    return { id: attempt.id, deliveryJobId: attempt.deliveryJobId, attemptNumber: attempt.attemptNumber };
  }

  markAttemptSent(attemptId: string, jobId: string, outgoingMessageId: string): void {
    this.database.transaction(() => {
      this.attempts.markSent(attemptId, outgoingMessageId);
      this.jobs.markSent(jobId, outgoingMessageId);
    });
    this.events.logAttemptSent(jobId, attemptId, outgoingMessageId);
    this.reconciler.reconcileAnnouncementStatus(jobId);
  }

  markAttemptFailedAndJobFailure(
    attemptId: string,
    jobId: string,
    status: 'retry_wait' | 'failed_permanent',
    failureKind: 'transient' | 'permanent' | 'invalid',
    errorCode: string,
    errorMessage: string,
    nextAttemptAt?: string
  ): void {
    this.database.transaction(() => {
      this.attempts.markFailed(attemptId, failureKind, errorCode, errorMessage);
      this.jobs.markFailure(jobId, status, errorCode, errorMessage, nextAttemptAt);
    });
    this.events.logAttemptFailed(jobId, attemptId, failureKind, errorCode);
    this.events.logJobStateChanged(jobId, 'sending', status, 'INFO', { errorCode });
    this.reconciler.reconcileAnnouncementStatus(jobId);
  }

  markAttemptUncertainAndJobUncertain(
    attemptId: string,
    jobId: string,
    errorCode: string,
    errorMessage: string
  ): void {
    this.database.transaction(() => {
      this.attempts.markUncertain(attemptId, 'ambiguous', errorCode, errorMessage);
      this.jobs.markFailure(jobId, 'uncertain', errorCode, errorMessage);
    });
    this.events.logAttemptUncertain(jobId, attemptId, errorCode);
    this.events.logJobStateChanged(jobId, 'sending', 'uncertain', 'WARN', { errorCode });
    this.reconciler.reconcileAnnouncementStatus(jobId);
  }

  markAttemptFailed(
    attemptId: string,
    jobId: string,
    failureKind: 'transient' | 'permanent' | 'invalid',
    errorCode: string,
    errorMessage: string
  ): void {
    this.attempts.markFailed(attemptId, failureKind, errorCode, errorMessage);
    this.events.logAttemptFailed(jobId, attemptId, failureKind, errorCode);
  }

  markAttemptUncertain(
    attemptId: string,
    jobId: string,
    errorCode: string,
    errorMessage: string
  ): void {
    this.attempts.markUncertain(attemptId, 'ambiguous', errorCode, errorMessage);
    this.events.logAttemptUncertain(jobId, attemptId, errorCode);
  }

  markStartedAsUncertainForJob(
    job: DeliveryJob,
    errorCode: string,
    errorMessage: string
  ): number {
    const recoveredAttempts = this.attempts.markStartedAsUncertainForJob(
      job.id,
      errorCode,
      errorMessage
    );
    this.events.logRecoveredAttemptsUncertain(job.id, errorCode, recoveredAttempts);
    return recoveredAttempts;
  }

  resolveUncertainAttemptsForJob(
    jobId: string,
    actualStatus: 'sent' | 'failed_permanent',
    outgoingMessageId?: string
  ): number {
    return this.attempts.resolveUncertainForJob(
      jobId,
      actualStatus === 'sent' ? 'sent' : 'failed',
      outgoingMessageId
    );
  }

  reconcileAnnouncementStatus(jobId: string): void {
    this.reconciler.reconcileAnnouncementStatus(jobId);
  }
}
