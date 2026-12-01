# Fix Log: Remediation — Interrupted Media Recovery Readability

**Date and time:** 2026-11-28 14:28 +08:00
**Agent:** AI assistant using Copilot SDK in VS Code
**Moderator:** Not specified
**Status:** Implemented and verified; independent QA retest pending
**Fix type:** Bug Fix

## 1. Trigger

- **QA report:** [`../test/2026-11-28_remediation-plan-independent-qa.md`](../test/2026-11-28_remediation-plan-independent-qa.md)
- **Defect ID:** BUG-03
- **Severity:** Medium
- **Error summary:** Interrupted image recovery checked file metadata but not read access, and non-`ENOENT` errors could abort startup.

## 2. Affected Scope

**Phase:** Remediation R7 follow-up
**Components:** Interrupted announcement recovery and local media access
**Contract impact:** Recovery now requires a regular, nonempty file that can be opened read-only. Missing, unreadable, and filesystem-check failures hold the announcement without delivery jobs and do not abort recovery.

## 3. Reproduction

**Expected behavior:**

If recovery cannot safely open persisted image media, it holds the announcement, creates no delivery jobs, emits a bounded diagnostic, and continues processing other interrupted announcements.

**Actual behavior before the fix:**

Recovery used `stat()` only. It could queue a file that later failed during dispatch, while non-`ENOENT` errors from `stat()` propagated and could fail application startup.

**Steps to reproduce:**

1. Persist an interrupted image announcement whose media check fails with `EACCES`.
2. Run `recoverInterrupted()`.
3. Verify recovery resolves, the announcement is held, no delivery jobs are created, and the warning contains only a safe error code.

## 4. Root Cause

The recovery preflight treated metadata as proof of readability and special-cased only missing paths. It did not test that the running service could open the media or contain other filesystem errors at the recovery boundary.

## 5. Changes Made

- Opened regular, nonempty media files with read-only access and closed the handle before recovery queues work.
- Contained filesystem-check errors in interrupted recovery and mapped them to safe codes: missing/unavailable, unreadable (`EACCES`/`EPERM`), or generic check failure.
- Held affected announcements without creating jobs and continued the recovery loop.
- Added a deterministic `EACCES` regression test through the media-check dependency seam, asserting held state, no delivery jobs, and sanitized diagnostics.
- Updated the architecture recovery contract.

**Files modified:**

- `src/ingestion/announcement-pipeline.ts`
- `tests/unit/phase3-ingestion.test.ts`
- `docs/architecture.md`

**Files created:**

- `docs/logs/fixes/2026-11-28_remediation-fix-media-readability.md`

**Files deleted:** None

## 6. Verification Before Retest

**Commands run:**

```text
npm test -- tests/unit/phase3-ingestion.test.ts
npm run typecheck
npm run build
npm test
git diff --check
```

**Results:**

- **Passed:** Focused ingestion suite (21 tests); typecheck; build; full suite (136 tests across 15 files); tracked diff whitespace check.
- **Failed:** None known.
- **Skipped / blocked:** Independent QA retest and native POSIX permission test; this Windows run uses a deterministic synthetic `EACCES`.

## 7. Ready for Independent Retest

- [x] Yes — implementation and verification are complete; independent retest is still pending.
- [ ] No — verification is still in progress.

**Remaining risk:** A read-only open preflight cannot prevent media from changing or becoming unreadable after the check; dispatch must continue handling later read failures safely.

## 8. Commit and Follow-up

**Commit:** `76ee4c4bc57fb3a016d47e8813c0dd5650260a7a`
**Related documentation:** [Architecture](../../architecture.md) and the [QA report](../test/2026-11-28_remediation-plan-independent-qa.md).
