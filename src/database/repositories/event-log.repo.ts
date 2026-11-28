import type { DatabaseClient } from '../client.js';
import type { EventLevel } from '../../shared/types.js';

export interface EventLogInput {
  eventType: string;
  relatedEntityType?: string | null;
  relatedEntityId?: string | null;
  level: EventLevel;
  details: Readonly<Record<string, unknown>>;
}

export interface AiTokenCounts {
  promptTokenCount: number | null;
  candidatesTokenCount: number | null;
  totalTokenCount: number | null;
}

export interface AiTokenUsageInput {
  relatedEntityType: string;
  relatedEntityId: string;
  attempt: number;
  usage: AiTokenCounts;
}

const SAFE_STRING_DETAIL_KEYS = new Set([
  'workerId', 'attemptId', 'decision', 'errorCode', 'failureKind', 'outcome',
  'status', 'from', 'to', 'resolution', 'outgoingMessageId', 'operatorId',
  'evidenceReference', 'resolutionReason'
]);
const SAFE_NUMBER_DETAIL_KEYS = new Set([
  'announcementSeq', 'languageOrder', 'attemptNumber', 'maxAttempts', 'backoffMs',
  'recoveredAttempts', 'deliveryJobs', 'recovered', 'attempt', 'score',
  'validationRetries', 'errorCount', 'promptTokenCount', 'candidatesTokenCount',
  'totalTokenCount', 'status'
]);
const SAFE_BOOLEAN_DETAIL_KEYS = new Set(['automaticRetry']);
const SAFE_OBJECT_DETAIL_KEYS = new Set(['requestUsage', 'dailyUsage']);
const SAFE_EVENT_STATES = new Set([
  'pending', 'sending', 'retry_wait', 'sent', 'uncertain', 'failed_permanent',
  'completed', 'partial_failure', 'ignored', 'not_announcement', 'held_validation_failed'
]);
const SAFE_DETAIL_VALUES: Readonly<Record<string, ReadonlySet<string>>> = {
  decision: new Set(['retry_wait', 'uncertain', 'failed_permanent']),
  failureKind: new Set(['transient', 'permanent', 'invalid', 'ambiguous']),
  outcome: new Set(['none', 'uncertain', 'sent', 'failed_permanent']),
  status: SAFE_EVENT_STATES,
  from: SAFE_EVENT_STATES,
  to: SAFE_EVENT_STATES,
  resolution: new Set(['manual', 'manual_requeue']),
  resolutionReason: new Set(['delivery_verified', 'non_delivery_verified'])
};

export class EventLogRepository {
  constructor(private readonly client: DatabaseClient) {}

  append(input: EventLogInput): number {
    const result = this.client.prepare(`
      INSERT INTO event_logs
      (event_type, related_entity_type, related_entity_id, level, details_json)
      VALUES (?, ?, ?, ?, ?)
    `).run(
      input.eventType, input.relatedEntityType ?? null, input.relatedEntityId ?? null,
      input.level, JSON.stringify(sanitizeEventDetails(input.details))
    );
    return Number(result.lastInsertRowid);
  }

  appendAiTokenUsage(input: AiTokenUsageInput): number {
    const now = new Date();
    const startOfDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const startIso = startOfDay.toISOString();
    const endIso = new Date(startOfDay.getTime() + 24 * 60 * 60 * 1000).toISOString();

    return this.client.transaction(() => {
      const previous = this.client.prepare(`
        SELECT details_json FROM event_logs
        WHERE event_type = ? AND created_at >= ? AND created_at < ?
        ORDER BY created_at DESC, id DESC
        LIMIT 1
      `).get('AI_TOKEN_USAGE', startIso, endIso) as { details_json: string } | undefined;
      const previousDaily = previous ? readDailyUsage(previous.details_json) : zeroDailyTokenCounts();
      const dailyUsage = addTokenCounts(previousDaily, input.usage);
      return this.append({
        eventType: 'AI_TOKEN_USAGE',
        relatedEntityType: input.relatedEntityType,
        relatedEntityId: input.relatedEntityId,
        level: 'INFO',
        details: {
          attempt: input.attempt,
          requestUsage: input.usage,
          dailyUsage
        }
      });
    });
  }
}

function sanitizeEventDetails(details: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(details)) {
    const sanitized = sanitizeEventDetail(key, value);
    if (sanitized !== undefined) safe[key] = sanitized;
  }
  return safe;
}

function sanitizeEventDetail(key: string, value: unknown): unknown | undefined {
  if (SAFE_STRING_DETAIL_KEYS.has(key) && typeof value === 'string') {
    if (key === 'attemptId') {
      return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
        ? value
        : undefined;
    }
    if (key === 'workerId') {
      return /^dispatcher-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
        ? value
        : undefined;
    }
    if (key === 'outgoingMessageId') {
      return /^[A-Za-z0-9_-]{1,128}$/.test(value) && /[A-Za-z]/.test(value) ? value : undefined;
    }
    if (key === 'errorCode') {
      return /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(value) ? value : undefined;
    }
    if (key === 'operatorId') {
      return /^[\p{L}\p{N} ._@\\-]{1,128}$/u.test(value) ? value : undefined;
    }
    if (key === 'evidenceReference') {
      return /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(value) ? value : undefined;
    }
    return SAFE_DETAIL_VALUES[key]?.has(value) ? value : undefined;
  }
  if (SAFE_NUMBER_DETAIL_KEYS.has(key)) {
    return typeof value === 'number' && Number.isFinite(value) &&
      Math.abs(value) <= Number.MAX_SAFE_INTEGER
      ? value
      : undefined;
  }
  if (SAFE_BOOLEAN_DETAIL_KEYS.has(key)) {
    return typeof value === 'boolean' ? value : undefined;
  }
  if (
    SAFE_OBJECT_DETAIL_KEYS.has(key) &&
    isRecord(value)
  ) {
    return sanitizeEventDetails(value);
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface DailyTokenCounts {
  promptTokenCount: number;
  candidatesTokenCount: number;
  totalTokenCount: number;
}

function readDailyUsage(detailsJson: string): DailyTokenCounts {
  let value: unknown;
  try {
    value = JSON.parse(detailsJson) as unknown;
  } catch (error) {
    throw new Error('Cannot accumulate AI token usage from malformed event details', { cause: error });
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Cannot accumulate AI token usage from event without daily totals');
  }
  const details = value as Record<string, unknown>;
  const dailyUsage = details.dailyUsage;
  if (typeof dailyUsage !== 'object' || dailyUsage === null || Array.isArray(dailyUsage)) {
    throw new Error('Cannot accumulate AI token usage from invalid daily totals');
  }
  const counts = dailyUsage as Record<string, unknown>;
  return {
    promptTokenCount: readTokenCount(counts.promptTokenCount),
    candidatesTokenCount: readTokenCount(counts.candidatesTokenCount),
    totalTokenCount: readTokenCount(counts.totalTokenCount)
  };
}

function readTokenCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error('Cannot accumulate AI token usage from invalid token counts');
  }
  return value;
}

function zeroDailyTokenCounts(): DailyTokenCounts {
  return { promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 };
}

function addTokenCounts(previous: DailyTokenCounts, current: AiTokenCounts): DailyTokenCounts {
  return {
    promptTokenCount: addTokenCount(previous.promptTokenCount, current.promptTokenCount),
    candidatesTokenCount: addTokenCount(previous.candidatesTokenCount, current.candidatesTokenCount),
    totalTokenCount: addTokenCount(previous.totalTokenCount, current.totalTokenCount)
  };
}

function addTokenCount(previous: number, current: number | null): number {
  const total = previous + (current ?? 0);
  if (!Number.isSafeInteger(total)) throw new RangeError('Daily AI token usage exceeds the safe integer range');
  return total;
}
