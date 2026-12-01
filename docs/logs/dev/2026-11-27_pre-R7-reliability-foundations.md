# Development Log: Pre-R7 Reliability Foundations

**Date:** 2026-11-27
**Agent:** AI assistant using Copilot SDK in VS Code
**Status:** Implementation committed as `18f5841`; automated verification
passed; follow-up audit recorded separately; independent QA pending

## 1. Objective

Implement the three approved reliability foundations before continuing the
combined R7 work:

- Keep delivery attempt history monotonic when the retry budget is reset.
- Prevent source-derived or identifying content from entering operational
  event details.
- Drain active work safely during shutdown and keep SQLite open until no
  in-flight operation can use it.

The existing R6 worktree edits were preserved.

## 2. Implementation

### Delivery attempt history and requeue

- Attempt numbers are now allocated by the repository as the next per-job
  history sequence; they no longer derive from `delivery_jobs.attempts`.
- Added additive migration `004_failed_delivery_requeue.sql` with a
  backfilled `failed_permanently_at` timestamp and an index for failed-job
  lookup.
- Added bounded `listFailedJobs()` summaries that omit destination JIDs,
  message content, media paths, and free-form error messages.
- Added a transactional requeue path restricted to `failed_permanent`.
  Requeue resets the retry budget and current failure state while retaining
  all attempt records. `uncertain` jobs remain ineligible.

### Safe operational event details

- `EventLogRepository.append()` now stores only an explicit allowlist of
  structured operational details, including validated error codes, statuses,
  counts, token metrics, and UUID correlation IDs.
- Group JIDs, free-form error/validation messages, arrays, and raw payload
  details are omitted.
- AI held/failure events now record an error count and safe error metadata,
  not validation text.

### Shutdown safety

- Ingestion can reject new queue admissions, wait for queued work, and report a
  bounded drain timeout without abandoning active processing.
- WhatsApp adapters stop new intake and await active inbound callbacks during
  disconnect.
- Shutdown stops dispatch and drains active sends before disconnecting,
  drains inbound/ingestion and retention work, and checkpoints/closes SQLite
  only after successful drains.
- Repeated signals share one shutdown promise. The successful path flushes
  Pino before exit code `0`; the process enforces a 30-second hard deadline
  and exits with code `1` on failure/timeout.

## 3. Documentation

- Updated [architecture.md](../../architecture.md) with attempt-history,
  requeue, safe event-detail, and shutdown contracts.
- Updated [remediation-plan.md](../../audits/remediation-plan.md) so the
  upcoming R7 acceptance criteria match the implemented safety contracts.

## 4. Verification

Commands executed:

- `npx vitest run tests/unit/phase1-database.test.ts tests/unit/phase5-delivery-queue.test.ts tests/unit/phase3-ingestion.test.ts tests/integration/e2e-pipeline.test.ts tests/unit/remediation-r4.test.ts tests/unit/remediation-r3.test.ts tests/unit/remediation-r1.test.ts` — **7 files, 79 tests passed**.
- `npm test` — **13 files, 124 tests passed**.
- `npm run typecheck` — **passed**.
- `npm run build` — **passed**.
- `git diff --check` — **passed**.

Focused coverage verifies legacy migration backfill, requeue eligibility and
multiple retry-budget resets with preserved monotonic history, event-detail
redaction, ingestion timeout/rejection behavior, and keeping SQLite open while
an inbound AI operation is active.

## 5. Remaining Scope and Risks

- No dashboard route or standalone operator CLI was added; the failed-job
  listing and requeue operations are backend APIs for a later authorized
  operator surface.
- Historical event-log rows are not rewritten; the allowlist applies to new
  repository writes.
- Main-process signal/exit behavior is not exercised by spawning a separate
  process in this suite; adapter/ingestion lifecycle and build checks pass.
- Independent QA remains pending.
- Implementation commit: `18f58417834bcd8a871b59b8731fc4e151e0296e`
- Follow-up audit: [remediation-phase-audits.md](../../audits/remediation-phase-audits.md)
