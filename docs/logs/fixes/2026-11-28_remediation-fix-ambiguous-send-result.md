# Fix Log: Remediation — Ambiguous Send Result Without Message ID

**Date and time:** 2026-11-28 14:20 +08:00
**Agent:** AI assistant using Copilot SDK in VS Code
**Moderator:** Not specified
**Status:** Completed; independent QA retest pending
**Fix type:** Bug Fix

## 1. Trigger

- **QA report:** [`../test/2026-11-28_remediation-plan-independent-qa.md`](../test/2026-11-28_remediation-plan-independent-qa.md)
- **Defect ID:** BUG-01
- **Severity:** High
- **Error summary:** A resolved WhatsApp send without an outgoing message ID was classified as transient and could be automatically retried.

## 2. Affected Scope

**Phase:** Remediation R1–R7 follow-up
**Components:** Baileys WhatsApp adapter, delivery retry policy, delivery attempt tracking
**Contract impact:** A resolved send without its provider-assigned message ID is now an ambiguous outcome. It transitions to `uncertain` and is never automatically retried.

## 3. Reproduction

**Expected behavior:**

A send that may have reached WhatsApp must remain `uncertain` if Baileys resolves without an outgoing message ID. It must not be placed in `retry_wait`.

**Actual behavior before the fix:**

The adapter threw `WhatsAppTransientError` after the send promise resolved without an ID. The retry policy returned `retry_wait`.

**Steps to reproduce:**

1. Use a test socket whose `sendMessage()` resolves without `key.id`.
2. Call the adapter send path.
3. Pass the resulting error through delivery dispatch.
4. Observe that the delivery job is held as `uncertain`, the attempt is recorded as ambiguous, and no retry is scheduled.

## 4. Root Cause

The adapter treated the missing result identifier as a transient transport failure even though the provider send promise had already resolved. The delivery retry policy therefore considered the outcome retryable without evidence that WhatsApp had rejected the send.

## 5. Changes Made

- Added a general `WhatsAppAmbiguousOutcomeError`; retained `WhatsAppAmbiguousTimeoutError` as a specific subtype so existing timeout behavior and diagnostic code remain stable.
- Classified a resolved send without an outgoing message ID as ambiguous and passed that classification through the adapter boundary.
- Updated the retry policy to persist general ambiguous outcomes as `uncertain`, with no retry time.
- Added adapter and dispatcher regression tests for the missing-ID path and no-retry behavior.
- Updated the Baileys integration specification and architecture contract.

**Files modified:**

- `src/whatsapp/errors.ts`
- `src/whatsapp/baileys-client.ts`
- `src/delivery/retry-policy.ts`
- `src/delivery/dispatcher.ts`
- `tests/unit/baileys-error-boundary.test.ts`
- `tests/unit/phase5-delivery-queue.test.ts`
- `docs/BAILEYS_INTEGRATION_SPEC.md`
- `docs/architecture.md`

**Files created:**

- `docs/logs/fixes/2026-11-28_remediation-fix-ambiguous-send-result.md`

**Files deleted:** None

## 6. Verification Before Retest

**Commands run:**

```text
npm test -- tests/unit/baileys-error-boundary.test.ts tests/unit/phase5-delivery-queue.test.ts
npm run typecheck
npm test
npm run build
git diff --check
```

**Results:**

- **Passed:** Focused regression — 2 files, 36 tests; full suite — 15 files, 135 tests; typecheck; production build; `git diff --check`.
- **Failed and corrected:** The first focused run exposed that `dispatchOnce()` returned `failed` for a persisted uncertain outcome. The dispatcher now returns `uncertain`; focused tests were rerun successfully.
- **Skipped / blocked:** Independent QA retest and live Baileys verification; this fix log does not close BUG-01.

## 7. Ready for Independent Retest

- [x] Yes — Tester should append the retest to [`../test/2026-11-28_remediation-plan-independent-qa.md`](../test/2026-11-28_remediation-plan-independent-qa.md).

**Remaining risk:** An uncertain job still requires an authorized operator workflow to verify the remote outcome; this fix intentionally does not retry it.

## 8. Commit and Follow-up

**Commit:** The fix commit SHA will be recorded in a follow-up documentation update.
**Related documentation:** [Baileys integration specification](../../BAILEYS_INTEGRATION_SPEC.md), [architecture](../../architecture.md), and the [QA report](../test/2026-11-28_remediation-plan-independent-qa.md).
