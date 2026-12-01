# Development Log: Phase R6 — Ingestion Pipeline Improvements

**Date and time:** 2026-11-27 18:50
**Agent:** AI assistant using Copilot SDK in VS Code
**Moderator:** Not specified
**Status:** Implementation and verification complete; independent QA pending

## 1. Objective

Implement R6 from the remediation plan: decouple ingestion from delivery,
bound and order ingestion work, preserve inbound message immutability, improve
recovery and content deduplication, resolve uncertain deliveries, and handle
oversized media as a domain-specific warning.

## 2. Scope and Acceptance Criteria

**Authorized phase:** R6 — Ingestion Pipeline Improvements
**Acceptance criteria:**

- Ingestion emits a shared announcement-ready callback without importing
  delivery modules.
- Pending work is timestamp-ordered, bounded, and instrumented.
- Inbound media objects are not mutated; content hashes reflect original media.
- Interrupted image-only work is requeued only when its media is available.
- Recent content duplicates are rejected using a configurable time window.
- Uncertain delivery jobs can be resolved only to confirmed `sent` or
  `failed_permanent` states with an audit event.
- Oversized media is warned and skipped without aborting later messages in the
  same upsert batch.

**Explicitly out of scope:**

- Adding a new admin dashboard route or standalone operator CLI.
- Live WhatsApp, model-provider, or production-data testing.
- Introducing a new database migration; the existing `content_hash` index is
  reused.

## 3. References

- [Remediation plan](../../audits/remediation-plan.md)
- [Architecture](../../architecture.md)
- [Consolidated remediation audit](../../audits/remediation-phase-audits.md)
- [Queue and reliability skill](../../../.github/skills/queue-and-reliability/SKILL.md)
- [Database management skill](../../../.github/skills/database-management/SKILL.md)

## 4. Changes Made

**Files created:**

- `src/shared/announcement-ready.ts`
- `docs/logs/dev/2026-11-27_phase-R6-ingestion-pipeline-improvements.md`

**Files modified:**

- `.env.example`
- `docs/architecture.md`
- `docs/audits/remediation-phase-audits.md`
- `src/app.ts`
- `src/config/env.ts`
- `src/database/repositories/delivery-job.repo.ts`
- `src/database/repositories/source-message.repo.ts`
- `src/delivery/announcement-validator.ts`
- `src/delivery/attempt-tracker.ts`
- `src/delivery/queue.ts`
- `src/ingestion/announcement-pipeline.ts`
- `src/ingestion/deduplicator.ts`
- `src/ingestion/gatekeeper.ts`
- `src/ingestion/message-ingestor.ts`
- `src/whatsapp/errors.ts`
- `src/whatsapp/event-normalizer.ts`
- `tests/integration/e2e-pipeline.test.ts`
- `tests/unit/phase0-init.test.ts`
- `tests/unit/phase2-whatsapp-mock.test.ts`
- `tests/unit/phase3-ingestion.test.ts`
- `tests/unit/phase5-delivery-queue.test.ts`
- `tests/unit/remediation-r1.test.ts`
- `tests/unit/remediation-r2.test.ts`
- `tests/unit/remediation-r3.test.ts`

**Files deleted:** None

**Implementation summary:**

- Added the shared `AnnouncementReadyPayload`; application composition wires
  it to durable queue persistence. Ingestion no longer depends on delivery.
- Added binary-search insertion into the timestamp/arrival-ordered pending
  queue, `MAX_INGESTION_QUEUE_SIZE` (default 100), warning-level rejection at
  capacity, and trace queue-depth metadata.
- Cloned message/media objects and released buffers only on processed result
  objects. Content hashes are computed before media persistence.
- Added `CONTENT_DEDUP_WINDOW_SECONDS` (default 60; zero disables this check)
  and a recent-hash repository lookup.
- Recovered `IMAGE_ONLY` work through passthrough queueing when the source
  media file exists; missing media remains held with a warning and no jobs.
- Added transactional uncertain-job resolution, audit logging, and
  announcement reconciliation. Runtime checks reject unsupported resolution
  statuses.
- Added `MediaSizeExceededError`; the normalizer warns and skips the oversized
  item while continuing the batch.
- Updated architecture, affected constructors/config fixtures, focused tests,
  and this phase log.

## 5. Technical Decisions and Deviations

- **Decision:** Content-hash deduplication uses the plan's global
  `content_hash` lookup.
  **Rationale:** This follows the authorized R6 query. The risk of suppressing
  identical but distinct messages remains and is recorded in the audit log.
- **Decision:** Missing image media uses `held_validation_failed`.
  **Rationale:** The current persisted status model has no media-specific hold
  status; work is explicitly held and warned rather than silently discarded
  or queued with an unusable path.
- **Decision:** The uncertain resolver is a public queue/application method;
  no UI or standalone CLI was added.
  **Rationale:** R6 defines the queue transition primitive, while the
  repository has no existing authenticated admin or operator CLI surface.
- **Deviation:** No new migration was created.
  **Rationale:** The `source_messages.content_hash` index already exists and
  supports the new lookup.
- **Deviation:** The lookup also has an upper timestamp bound, so the existing
  timestamp must be within the configured interval on either side of the
  incoming message timestamp.
  **Rationale:** Without it, a future-dated row could suppress a message even
  when it lies outside the intended time window.

## 6. Deliverables

| Deliverable | Status | Description |
|---|---|---|
| Ingestion/delivery decoupling | Complete | Shared callback wired in `src/app.ts`; no delivery imports in the ingestion orchestrator. |
| Sorted bounded queue | Complete | Stable timestamp/arrival insertion, capacity warning, and depth trace metadata. |
| Input immutability and content hashes | Complete | Original message/media buffers remain unchanged; media hash tests added. |
| IMAGE_ONLY recovery | Complete | Existing media is requeued; missing media is held and warned. |
| Content-hash deduplication | Complete | Configurable timestamp window; global scope risk recorded in audit. |
| Uncertain-job resolution | Complete | Only `sent`/`failed_permanent`; state, event, and reconciliation are transactional. |
| Oversized media handling | Complete | Domain-specific warning; offending item skipped and batch continues. |
| Operator-facing UI/CLI | Follow-up | Queue method is public; no dashboard/CLI integration exists in this phase. |

## 7. Verification

**Commands run:**

```text
npm test
npm run typecheck
git diff --check
```

**Results:**

- **Passed:** `npm test` — 13 files, 120 tests.
- **Passed:** `npm run typecheck`.
- **Passed:** `git diff --check`.
- **Fixed during verification:** The first full run exposed a Phase 2 test that
  still expected oversized media to throw. Updated it to assert the planned
  warning-and-skip behavior, then reran the full suite successfully.
- **Skipped:** Production build; the R6 verification checklist requires tests
  and typecheck, and no build-specific configuration changed.
- **Skipped:** Independent Tester QA and live integrations; no dedicated
  WhatsApp account or live model is authorized for this verification.

## 8. Risks, Known Issues, and Follow-up

- A global content-hash match within 60 seconds can suppress a legitimate
  repeated notice or identical content from a different source group. Review
  this policy before increasing the window or adding source groups.
- `held_validation_failed` does not identify missing media distinctly; add a
  dedicated status only with an approved schema/lifecycle change.
- A protected admin/CLI integration is still needed for an operator workflow
  around `resolveUncertain()`. Operators must verify remote delivery before
  choosing a terminal state.
- **Tester focus:** Verify the callback boundary, queue-capacity behavior,
  ordering/ties, buffer immutability, image-only recovery with missing files,
  recent-hash boundaries, transactional uncertain resolution, and batch
  continuation after oversized media.

## 9. Commit and Documentation

**Commit:** Included in the R6 phase commit; the hash is reported in the phase
completion summary.
**Related documentation:** [Architecture](../../architecture.md);
[remediation audit](../../audits/remediation-phase-audits.md).
