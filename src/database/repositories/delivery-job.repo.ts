import { DuplicateRecordError } from '../../shared/errors.js';
import type { DeliveryJob, DeliveryJobInput, DeliveryStatus } from '../../shared/types.js';
import type { DatabaseClient } from '../client.js';

type DeliveryRow = {
  id: string; announcement_id: string; announcement_seq: number; source_timestamp_ms: number;
  language_code: DeliveryJobInput['languageCode']; language_order: 1 | 2 | 3 | 4;
  target_group_jid: string; payload_type: DeliveryJobInput['payloadType']; text_content: string | null;
  media_local_path: string | null; media_mime_type: string | null; idempotency_key: string;
  status: DeliveryStatus; attempts: number; max_attempts: number; next_attempt_at: string;
  lease_owner: string | null; lease_expires_at: string | null; outgoing_message_id: string | null;
  last_error_code: string | null; last_error_message: string | null; created_at: string;
  sent_at: string | null; updated_at: string;
};

export type FailedDeliveryJobSummary = Readonly<{
  id: string;
  announcementId: string;
  announcementSeq: number;
  sourceTimestampMs: number;
  languageCode: DeliveryJobInput['languageCode'];
  attempts: number;
  maxAttempts: number;
  lastErrorCode: string | null;
  failedPermanentlyAt: string;
  createdAt: string;
  updatedAt: string;
}>;

export type UncertainDeliveryJobSummary = Readonly<{
  id: string;
  announcementId: string;
  announcementSeq: number;
  sourceTimestampMs: number;
  languageCode: DeliveryJobInput['languageCode'];
  targetGroupJid: string;
  attempts: number;
  maxAttempts: number;
  lastErrorCode: string | null;
  createdAt: string;
  updatedAt: string;
}>;

type FailedDeliveryJobRow = {
  id: string;
  announcement_id: string;
  announcement_seq: number;
  source_timestamp_ms: number;
  language_code: DeliveryJobInput['languageCode'];
  attempts: number;
  max_attempts: number;
  last_error_code: string | null;
  failed_permanently_at: string;
  created_at: string;
  updated_at: string;
};

type UncertainDeliveryJobRow = {
  id: string;
  announcement_id: string;
  announcement_seq: number;
  source_timestamp_ms: number;
  language_code: DeliveryJobInput['languageCode'];
  target_group_jid: string;
  attempts: number;
  max_attempts: number;
  last_error_code: string | null;
  created_at: string;
  updated_at: string;
};

const DELIVERY_JOB_COLUMNS = [
  'id', 'announcement_id', 'announcement_seq', 'source_timestamp_ms', 'language_code',
  'language_order', 'target_group_jid', 'payload_type', 'text_content', 'media_local_path',
  'media_mime_type', 'idempotency_key', 'status', 'attempts', 'max_attempts',
  'next_attempt_at', 'lease_owner', 'lease_expires_at', 'outgoing_message_id',
  'last_error_code', 'last_error_message', 'created_at', 'sent_at', 'updated_at'
].join(', ');

function map(row: DeliveryRow): DeliveryJob {
  return {
    id: row.id, announcementId: row.announcement_id, announcementSeq: row.announcement_seq,
    sourceTimestampMs: row.source_timestamp_ms, languageCode: row.language_code,
    languageOrder: row.language_order, targetGroupJid: row.target_group_jid,
    payloadType: row.payload_type, textContent: row.text_content,
    mediaLocalPath: row.media_local_path, mediaMimeType: row.media_mime_type,
    idempotencyKey: row.idempotency_key, status: row.status, attempts: row.attempts,
    maxAttempts: row.max_attempts, nextAttemptAt: row.next_attempt_at, leaseOwner: row.lease_owner,
    leaseExpiresAt: row.lease_expires_at, outgoingMessageId: row.outgoing_message_id,
    lastErrorCode: row.last_error_code, lastErrorMessage: row.last_error_message,
    createdAt: row.created_at, sentAt: row.sent_at, updatedAt: row.updated_at
  };
}

export class DeliveryJobRepository {
  constructor(private readonly client: DatabaseClient) {}

  insert(input: DeliveryJobInput): DeliveryJob {
    try {
      return this.insertRaw(input);
    } catch (error) {
      if (error instanceof Error && error.message.includes('UNIQUE constraint failed: delivery_jobs.idempotency_key')) {
        throw new DuplicateRecordError('delivery idempotency key', input.idempotencyKey);
      }
      if (error instanceof Error && error.message.includes('UNIQUE constraint failed: delivery_jobs.id')) {
        throw new DuplicateRecordError('delivery job', input.id);
      }
      throw error;
    }
  }

  insertAtomic(inputs: ReadonlyArray<DeliveryJobInput>): DeliveryJob[] {
    return this.client.transaction(() => inputs.map((input) => this.insert(input)));
  }

  private insertRaw(input: DeliveryJobInput): DeliveryJob {
    const row = this.client.prepare(`
      INSERT INTO delivery_jobs
      (id, announcement_id, announcement_seq, source_timestamp_ms, language_code, language_order,
       target_group_jid, payload_type, text_content, media_local_path, media_mime_type, idempotency_key, status, max_attempts)
      VALUES (@id, @announcementId, @announcementSeq, @sourceTimestampMs, @languageCode, @languageOrder,
       @targetGroupJid, @payloadType, @textContent, @mediaLocalPath, @mediaMimeType, @idempotencyKey, 'pending', @maxAttempts)
      RETURNING ${DELIVERY_JOB_COLUMNS}
    `).get({
      ...input, textContent: input.textContent ?? null, mediaLocalPath: input.mediaLocalPath ?? null,
      mediaMimeType: input.mediaMimeType ?? null, maxAttempts: input.maxAttempts ?? 5
    }) as DeliveryRow | undefined;
    if (!row) throw new Error('Inserted delivery job could not be read');
    return map(row);
  }

  findById(id: string): DeliveryJob | null {
    const row = this.client.prepare(
      `SELECT ${DELIVERY_JOB_COLUMNS} FROM delivery_jobs WHERE id = ?`
    ).get(id) as DeliveryRow | undefined;
    return row ? map(row) : null;
  }

  listForAnnouncement(announcementId: string): DeliveryJob[] {
    const rows = this.client.prepare(
      `SELECT ${DELIVERY_JOB_COLUMNS}
       FROM delivery_jobs WHERE announcement_id = ? ORDER BY language_order ASC`
    ).all(announcementId) as DeliveryRow[];
    return rows.map(map);
  }

  listFailedJobs(limit: number): FailedDeliveryJobSummary[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new RangeError('Failed-job limit must be an integer between 1 and 100');
    }
    const rows = this.client.prepare(`
      SELECT id, announcement_id, announcement_seq, source_timestamp_ms, language_code,
        attempts, max_attempts, last_error_code, failed_permanently_at, created_at, updated_at
      FROM delivery_jobs
      WHERE status = 'failed_permanent'
      ORDER BY failed_permanently_at DESC, source_timestamp_ms ASC, announcement_seq ASC, language_order ASC
      LIMIT ?
    `).all(limit) as FailedDeliveryJobRow[];
    return rows.map((row) => ({
      id: row.id,
      announcementId: row.announcement_id,
      announcementSeq: row.announcement_seq,
      sourceTimestampMs: row.source_timestamp_ms,
      languageCode: row.language_code,
      attempts: row.attempts,
      maxAttempts: row.max_attempts,
      lastErrorCode: row.last_error_code,
      failedPermanentlyAt: row.failed_permanently_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }));
  }

  listUncertainJobs(limit: number): UncertainDeliveryJobSummary[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new RangeError('Uncertain-job limit must be an integer between 1 and 100');
    }
    const rows = this.client.prepare(`
      SELECT id, announcement_id, announcement_seq, source_timestamp_ms, language_code,
        target_group_jid, attempts, max_attempts, last_error_code, created_at, updated_at
      FROM delivery_jobs
      WHERE status = 'uncertain'
      ORDER BY updated_at ASC, id ASC
      LIMIT ?
    `).all(limit) as UncertainDeliveryJobRow[];
    return rows.map((row) => ({
      id: row.id,
      announcementId: row.announcement_id,
      announcementSeq: row.announcement_seq,
      sourceTimestampMs: row.source_timestamp_ms,
      languageCode: row.language_code,
      targetGroupJid: row.target_group_jid,
      attempts: row.attempts,
      maxAttempts: row.max_attempts,
      lastErrorCode: row.last_error_code,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }));
  }

  pollNext(): Pick<DeliveryJob, 'id'> | null {
    const row = this.client.prepare(`
      SELECT candidate.id
      FROM delivery_jobs AS candidate
      WHERE candidate.status IN ('pending', 'retry_wait')
        AND candidate.next_attempt_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        AND NOT EXISTS (
          SELECT 1
          FROM delivery_jobs AS earlier
          WHERE earlier.target_group_jid = candidate.target_group_jid
            AND (
              earlier.source_timestamp_ms < candidate.source_timestamp_ms
              OR (
                earlier.source_timestamp_ms = candidate.source_timestamp_ms
                AND earlier.announcement_seq < candidate.announcement_seq
              )
              OR (
                earlier.source_timestamp_ms = candidate.source_timestamp_ms
                AND earlier.announcement_seq = candidate.announcement_seq
                AND earlier.language_order < candidate.language_order
              )
            )
            AND earlier.status IN ('pending', 'sending', 'retry_wait')
        )
      ORDER BY candidate.source_timestamp_ms ASC, candidate.announcement_seq ASC,
        candidate.language_order ASC LIMIT 1
    `).get() as Pick<DeliveryJob, 'id'> | undefined;
    return row ?? null;
  }

  claimNext(leaseOwner: string, leaseSeconds = 45): DeliveryJob | null {
    return this.client.transaction(() => {
      const job = this.pollNext();
      if (!job) return null;
      const result = this.client.prepare(`
        UPDATE delivery_jobs
        SET status = 'sending', attempts = attempts + 1, lease_owner = ?,
            lease_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE id = ? AND status IN ('pending', 'retry_wait')
      `).run(leaseOwner, `+${leaseSeconds} seconds`, job.id);
      return result.changes === 1 ? this.findById(job.id) : null;
    });
  }

  markSent(id: string, outgoingMessageId: string): void {
    this.transition(id, `
      status = 'sent', outgoing_message_id = ?, sent_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
      lease_owner = NULL, lease_expires_at = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    `, [outgoingMessageId], ['sending']);
  }

  markFailure(id: string, status: Extract<DeliveryStatus, 'retry_wait' | 'uncertain' | 'failed_permanent'>, code: string, message: string, nextAttemptAt?: string): void {
    this.transition(id, `
      status = ?, last_error_code = ?, last_error_message = ?, next_attempt_at = COALESCE(?, next_attempt_at),
      failed_permanently_at = CASE
        WHEN ? = 'failed_permanent' THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        ELSE NULL
      END,
      lease_owner = NULL, lease_expires_at = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    `, [status, code, message, nextAttemptAt ?? null, status], ['sending']);
  }

  resolveUncertain(
    id: string,
    actualStatus: Extract<DeliveryStatus, 'sent' | 'failed_permanent'>,
    outgoingMessageId?: string
  ): DeliveryJob {
    if (actualStatus !== 'sent' && actualStatus !== 'failed_permanent') {
      throw new Error(`Invalid uncertain delivery resolution status: ${actualStatus}`);
    }
    const result = this.client.prepare(`
      UPDATE delivery_jobs
      SET status = ?,
          outgoing_message_id = CASE
            WHEN ? = 'sent' THEN COALESCE(?, outgoing_message_id)
            ELSE NULL
          END,
          sent_at = CASE
            WHEN ? = 'sent' THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
            ELSE NULL
          END,
          failed_permanently_at = CASE
            WHEN ? = 'failed_permanent' THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
            ELSE NULL
          END,
          last_error_code = CASE
            WHEN ? = 'failed_permanent' THEN 'MANUAL_VERIFIED_NON_DELIVERY'
            ELSE NULL
          END,
          last_error_message = CASE
            WHEN ? = 'failed_permanent' THEN 'Remote non-delivery verified by operator'
            ELSE NULL
          END,
          lease_owner = NULL,
          lease_expires_at = NULL,
          updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE id = ? AND status = 'uncertain'
    `).run(
      actualStatus,
      actualStatus,
      outgoingMessageId ?? null,
      actualStatus,
      actualStatus,
      actualStatus,
      actualStatus,
      id
    );
    if (result.changes !== 1) {
      const existing = this.findById(id);
      if (!existing) throw new Error(`Delivery job not found: ${id}`);
      throw new Error(`Delivery job is not uncertain: ${id}`);
    }
    const resolved = this.findById(id);
    if (!resolved) throw new Error(`Resolved delivery job could not be read: ${id}`);
    return resolved;
  }

  requeue(id: string): DeliveryJob {
    const result = this.client.prepare(`
      UPDATE delivery_jobs
      SET status = 'pending', attempts = 0,
          next_attempt_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
          lease_owner = NULL, lease_expires_at = NULL,
          outgoing_message_id = NULL, sent_at = NULL,
          last_error_code = NULL, last_error_message = NULL,
          failed_permanently_at = NULL,
          updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE id = ? AND status = 'failed_permanent'
    `).run(id);
    if (result.changes !== 1) {
      const existing = this.findById(id);
      if (!existing) throw new Error(`Delivery job not found: ${id}`);
      throw new Error(`Delivery job is not failed_permanent: ${id}`);
    }
    const requeued = this.findById(id);
    if (!requeued) throw new Error(`Requeued delivery job could not be read: ${id}`);
    return requeued;
  }

  recoverExpiredSending(): number {
    return this.client.prepare(`
      UPDATE delivery_jobs SET status = 'uncertain', last_error_code = 'LEASE_EXPIRED_CRASH',
        last_error_message = 'Expired sending lease recovered without automatic resend',
        lease_owner = NULL, lease_expires_at = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE status = 'sending' AND lease_expires_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    `).run().changes;
  }

  findExpiredSending(): DeliveryJob[] {
    const rows = this.client.prepare(`
      SELECT ${DELIVERY_JOB_COLUMNS}
      FROM delivery_jobs
      WHERE status = 'sending'
        AND lease_expires_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    `).all() as DeliveryRow[];
    return rows.map(map);
  }

  private transition(id: string, assignments: string, parameters: unknown[], allowedStatuses: DeliveryStatus[]): void {
    const result = this.client.prepare(
      `UPDATE delivery_jobs SET ${assignments} WHERE id = ? AND status IN (${allowedStatuses.map(() => '?').join(', ')})`
    ).run(...parameters, id, ...allowedStatuses);
    if (result.changes !== 1) throw new Error(`Delivery job not found: ${id}`);
  }
}
