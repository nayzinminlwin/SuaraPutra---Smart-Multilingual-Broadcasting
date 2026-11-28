# Fix Log: Remediation — Uncertain Delivery Operator CLI

**Date and time:** 2026-11-28 14:46 +08:00
**Agent:** AI assistant using Copilot SDK in VS Code
**Moderator:** Not specified
**Status:** Implemented and verified; independent QA retest pending
**Fix type:** Bug Fix

## 1. Trigger

- **QA report:** [`../test/2026-11-28_remediation-plan-independent-qa.md`](../test/2026-11-28_remediation-plan-independent-qa.md)
- **Defect ID:** BUG-02
- **Severity:** Medium
- **Error summary:** Uncertain sends had a queue resolver but no supported operator interface to inspect or resolve them.

## 2. Affected Scope

**Phase:** Remediation R6 follow-up
**Components:** Delivery queue, attempt history, event logging, local operations CLI
**Contract impact:** Operators can list uncertain jobs read-only and resolve one only to `sent` or `failed_permanent`, with an exact-ID confirmation and safe evidence reference. The CLI does not send, retry, run migrations, or create a missing database.

## 3. Reproduction

**Expected behavior:**

An authorized local operator can identify an uncertain job, verify its remote outcome, and invoke only the supported terminal resolution. An unverified outcome remains uncertain.

**Actual behavior before the fix:**

`DeliveryQueue.resolveUncertain()` existed, but there was no list or resolution command. Health exposed only a count, and the runbook did not define an executable workflow.

**Steps to reproduce:**

1. Create a synthetic uncertain delivery job.
2. Run `npm run --silent ops:uncertain -- list`.
3. Verify the safe job summary is displayed without message content or media paths.
4. Resolve only after verifying the outcome, with a matching `--confirm` job ID and `--evidence-ref`.

## 4. Root Cause

The backend state transition was implemented without an operator-facing entry point. The existing resolver also lacked operator/evidence metadata and did not reconcile an uncertain attempt's final status or outgoing message ID.

## 5. Changes Made

- Added the `ops:uncertain` CLI with bounded read-only listing and guarded resolution commands.
- Required exact job-ID confirmation and a constrained evidence reference; derived operator identity from the local OS account.
- Refused to create or migrate a database. Listing opens an existing database read-only; resolution writes through a transaction.
- Added a shared uncertain-delivery operations service used by both the queue and CLI.
- Updated job and attempt outcomes consistently, recorded the outgoing message ID when available, and logged a sanitized operator/evidence audit event.
- Kept unknown outcomes held and provided no retry or send command.
- Updated architecture and operations runbook documentation.

**Files modified:**

- `package.json`
- `src/database/client.ts`
- `src/database/repositories/delivery-attempt.repo.ts`
- `src/database/repositories/delivery-job.repo.ts`
- `src/database/repositories/event-log.repo.ts`
- `src/delivery/attempt-tracker.ts`
- `src/delivery/queue.ts`
- `tests/unit/phase5-delivery-queue.test.ts`
- `docs/architecture.md`
- `docs/operations-runbook.md`

**Files created:**

- `scripts/uncertain-deliveries.ts`
- `src/delivery/uncertain-delivery-operations.ts`
- `docs/logs/fixes/2026-11-28_remediation-fix-uncertain-operator-cli.md`

**Files deleted:** None

## 6. Verification Before Retest

**Commands run:**

```text
npm test -- tests/unit/phase5-delivery-queue.test.ts
npm run typecheck
npm run build
npm run --silent ops:uncertain -- --help
npm test
git diff --check
```

**Results:**

- **Passed:** Focused delivery/CLI suite (35 tests); typecheck; build; CLI help smoke test; full suite (139 tests across 15 files); whitespace check.
- **Failed:** None.
- **Skipped / blocked:** Independent QA retest and live-host filesystem permission verification. CLI workflow tests use synthetic SQLite data.

## 7. Ready for Independent Retest

- [x] Yes — Tester should append the retest to [`../test/2026-11-28_remediation-plan-independent-qa.md`](../test/2026-11-28_remediation-plan-independent-qa.md).

**Remaining risk:** The CLI relies on host OS access control; users with write access to the database can bypass it. Event-log audit details follow the configured event-log retention period. No authenticated remote API or dashboard is included.

## 8. Commit and Follow-up

**Commit:** `ce1a4cc83d578361e5daf7c760b943dd363b831f`
**Related documentation:** [Architecture](../../architecture.md), [operations runbook](../../operations-runbook.md), and the [QA report](../test/2026-11-28_remediation-plan-independent-qa.md).
