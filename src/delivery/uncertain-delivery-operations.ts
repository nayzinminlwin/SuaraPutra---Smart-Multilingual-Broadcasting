import type { DeliveryJobRepository, UncertainDeliveryJobSummary } from '../database/repositories/delivery-job.repo.js';
import type { DatabaseClient } from '../database/client.js';
import type { DeliveryJob } from '../shared/types.js';
import type { DeliveryAttemptTracker } from './attempt-tracker.js';
import type { DeliveryEventLogger } from './event-logger.js';

export type UncertainDeliveryResolution = Readonly<{
  jobId: string;
  actualStatus: 'sent' | 'failed_permanent';
  operatorId: string;
  evidenceReference: string;
  outgoingMessageId?: string;
}>;

const OPERATOR_ID_PATTERN = /^[\p{L}\p{N} ._@\\-]{1,128}$/u;
const EVIDENCE_REFERENCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const OUTGOING_MESSAGE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export class UncertainDeliveryOperations {
  constructor(
    private readonly database: DatabaseClient,
    private readonly jobs: Pick<DeliveryJobRepository, 'listUncertainJobs' | 'resolveUncertain'>,
    private readonly eventLogger: DeliveryEventLogger,
    private readonly attemptTracker: Pick<
      DeliveryAttemptTracker,
      'resolveUncertainAttemptsForJob' | 'reconcileAnnouncementStatus'
    >
  ) {}

  list(limit = 50): UncertainDeliveryJobSummary[] {
    return this.jobs.listUncertainJobs(limit);
  }

  resolve(input: UncertainDeliveryResolution): DeliveryJob {
    validateResolution(input);
    return this.database.transaction(() => {
      const job = this.jobs.resolveUncertain(
        input.jobId,
        input.actualStatus,
        input.outgoingMessageId
      );
      this.attemptTracker.resolveUncertainAttemptsForJob(
        input.jobId,
        input.actualStatus,
        input.outgoingMessageId
      );
      this.eventLogger.logJobStateChanged(
        input.jobId,
        'uncertain',
        input.actualStatus,
        input.actualStatus === 'sent' ? 'INFO' : 'WARN',
        {
          resolution: 'manual',
          resolutionReason: input.actualStatus === 'sent'
            ? 'delivery_verified'
            : 'non_delivery_verified',
          operatorId: input.operatorId,
          evidenceReference: input.evidenceReference,
          ...(input.outgoingMessageId ? { outgoingMessageId: input.outgoingMessageId } : {})
        }
      );
      this.attemptTracker.reconcileAnnouncementStatus(input.jobId);
      return job;
    });
  }
}

function validateResolution(input: UncertainDeliveryResolution): void {
  if (!input.jobId.trim()) throw new TypeError('Delivery job ID is required');
  if (input.actualStatus !== 'sent' && input.actualStatus !== 'failed_permanent') {
    throw new TypeError('Uncertain deliveries may resolve only to sent or failed_permanent');
  }
  if (!OPERATOR_ID_PATTERN.test(input.operatorId)) {
    throw new TypeError('Operator ID must contain only printable letters, numbers, spaces, and ._@- characters');
  }
  if (!EVIDENCE_REFERENCE_PATTERN.test(input.evidenceReference)) {
    throw new TypeError('Evidence reference must be 1–128 characters using letters, numbers, and ._:/-');
  }
  if (input.outgoingMessageId !== undefined) {
    if (input.actualStatus !== 'sent') {
      throw new TypeError('Outgoing message ID may be supplied only when resolving as sent');
    }
    if (!OUTGOING_MESSAGE_ID_PATTERN.test(input.outgoingMessageId) || !/[A-Za-z]/.test(input.outgoingMessageId)) {
      throw new TypeError('Outgoing message ID has an invalid format');
    }
  }
}
