# Independent QA Report: Remediation Plan R1–R7

**Date:** 2026-11-28
**Tester:** AI assistant using Copilot SDK in VS Code
**Environment:** Windows; Node.js v22.23.3; npm 12.2.2; SQLite temporary/in-memory fixtures
**Build or commit under test:** `a0366056c15cd08b928e582fc87020579e1c1074`
**Status:** FAILED — BUG-01, BUG-02, and BUG-03 retests passed; live-provider checks remain blocked

## 1. Scope

**Task or implementation tested:** Independent review of the completed remediation plan, R1–R7, including connected ingestion, AI, persistence, delivery, recovery, logging, and shutdown behavior.

The executable plan defines R1–R7. The audit-log title mentions R1–R8, but no R8 phase is defined in the current [remediation plan](../../audits/remediation-plan.md).

**Requirements tested:**

- Phase criteria and recorded implementation evidence in the [development logs](../dev/).
- Startup ordering, migration discovery, injection, decomposed service boundaries, retention, AI request handling, ingestion backpressure, delivery retries, recovery, logging, and shutdown.
- At-most-once handling for uncertain send outcomes and separation of trusted routing from AI output.
- Repository regression suite, strict typecheck, production build, and the R7 repository searches.

**References:**

- [Remediation plan](../../audits/remediation-plan.md)
- [Consolidated remediation phase audits](../../audits/remediation-phase-audits.md)
- [Architecture](../../architecture.md)
- [Operations runbook](../../operations-runbook.md)
- [R1–R7 development logs](../dev/)

**Out of scope:** Live WhatsApp pairing, real Community/group verification, live provider calls, production database or credentials, Linux/POSIX permission testing, and spawned-process signal testing.

## 2. Test Results

| ID | Test / Scenario | Expected Result | Status | Evidence / Notes |
|---|---|---|---|---|
| T-01 | Full automated regression suite | All existing unit and integration tests pass | PASS | `npm test`: 15 files, 132 tests passed. E2E uses synthetic fixtures and mock transport. |
| T-02 | Typecheck and production build | Strict TypeScript checks and build succeed | PASS | `npm run typecheck` and `npm run build` both exited 0. |
| T-03 | R7 logging and database-boundary searches | No application `console.*`; no auth-path references in database code | PASS | `rg "console\." src` and `rg "whatsapp-auth" src/database` returned no matches. |
| T-04 | Missing outgoing ID after successful adapter call | An indeterminate send must not be automatically retried | PASS (retest) | Initial failure reproduced before the fix. At current workspace commit `47a16e9`, the Baileys adapter classifies the missing-ID result as ambiguous; delivery records `uncertain` and makes no second send. See BUG-01 retest below. |
| T-05 | Uncertain-send operator workflow | Operators can inspect and resolve only verified outcomes | PASS (retest) | Retested at `ce1a4cc83d578361e5daf7c760b943dd363b831f` using the actual CLI and temporary synthetic SQLite data. Listing, both allowed resolutions, persisted attempts/audit metadata, and invalid-command rejection passed. See BUG-02 retest below. |
| T-06 | Interrupted recovery with unreadable media | Unavailable media is held safely without terminal delivery failures or startup failure | PASS (retest) | At current workspace commit `47a16e9`, synthetic `EACCES` was contained: the announcement was held with no jobs, and recovery continued to a valid image. See BUG-03 retest below. |
| T-07 | Migration and retention safety | Additive migrations, backup, scheduled retention, and terminal-state safeguards work on synthetic DBs | PASS | Full suite includes R4 temporary-database coverage for backup, index plan, retention boundaries, and retained active statuses. |
| T-08 | Live Baileys replay, routing, send acknowledgment, and restart | Real provider behavior matches the mock and documented assumptions | BLOCKED | No dedicated live account or controlled WhatsApp groups were used. Provider replay and connected queue-full recovery remain unproven. |
| T-09 | Worktree integrity | QA leaves implementation files unchanged | PASS | No implementation files were changed; only this QA report was added. `git diff --check` passed. |

## 3. Automated Testing

**Commands run:**

```text
npm test
npm run typecheck
npm run build
rg "console\." src
rg "whatsapp-auth" src/database
npx tsx -e "import { RetryPolicy } from './src/delivery/retry-policy.ts'; import { WhatsAppTransientError } from './src/whatsapp/errors.ts'; console.log(JSON.stringify(new RetryPolicy({ random: () => 0 }).decide({ attempts: 1, maxAttempts: 5 }, new WhatsAppTransientError('WhatsApp returned no outgoing message ID'))));"
git diff --check
```

**Results:**

- **Passed:** 132 tests across 15 files; typecheck; build; both source searches; whitespace check.
- **Failed:** T-04, a focused retry-classification reproduction demonstrating an automatic retry disposition for the missing-ID case.
- **Skipped / blocked:** Live provider, real WhatsApp, process-level signal, POSIX permission, and provider replay tests; not safe or available in this environment.
- **Coverage:** No coverage command was run; no coverage percentage is claimed.

## 4. Issues Found

### BUG-01 — A resolved send without an outgoing ID is classified as transient

- **Severity:** High — potential duplicate publication
- **Category:** Reliability / Integration
- **Location:** [`baileys-client.ts`](../../../src/whatsapp/baileys-client.ts#L105), [`retry-policy.ts`](../../../src/delivery/retry-policy.ts)

**Expected:**

If `socket.sendMessage()` resolves but does not return an outgoing message ID, the outcome must not enter automatic retry. The remote send may already have been accepted; preserve it as uncertain or otherwise require verified non-delivery before retrying.

**Initial actual (before fix):**

The adapter throws `WhatsAppTransientError` after the send promise resolves without an ID. `RetryPolicy` treats that as `retry_wait` while attempts remain. The focused reproduction returned `status: "retry_wait"` and `code: "TRANSIENT_SEND_FAILURE"`.

**Steps to reproduce:**

1. Use a test socket whose `sendMessage()` resolves without `key.id`.
2. Call the adapter send path.
3. Pass the resulting transient error to the delivery retry policy.
4. Observe that the job becomes eligible for automatic retry.

**Initial evidence:**

The missing-ID branch follows the awaited `socket.sendMessage()` result and throws a transient error. The independently executed retry-policy reproduction produced `retry_wait`. If WhatsApp accepted the original send, retrying can duplicate the broadcast and violate the at-most-once uncertain-send contract.

**Initial required action:** Change the adapter outcome classification and add a focused regression test proving that a resolved send with a missing ID is never automatically retried. The fix was implemented and independently retested below.

**Retest outcome (2026-11-28): PASS**

- **Workspace under test:** `47a16e9cbeec81b10e599bbdaa23d47dbf551923`, including fix commit `368a8b94cc42572af15bf6853fa3d087249d4018`.
- The Baileys adapter test used a synthetic socket whose send resolved without `key.id`; the adapter surfaced `WhatsAppAmbiguousOutcomeError` with failure kind `ambiguous`.
- The retry-policy and dispatcher regressions confirmed `uncertain`, no retry timestamp, an uncertain attempt record, and no second send.
- **Run result:** 3 focused files passed; 60 tests passed across the combined BUG-01/BUG-03 run.
- **Limitations:** No live WhatsApp send or provider acknowledgment was exercised.

### BUG-02 — Uncertain sends have no operator-facing resolution surface

- **Severity:** Medium — operational recovery gap
- **Category:** Reliability / Integration
- **Location:** [`queue.ts`](../../../src/delivery/queue.ts), [`health.ts`](../../../src/observability/health.ts), [Operations runbook](../../operations-runbook.md)

**Expected:**

Operators must be able to identify an uncertain job, verify its remote outcome, and invoke only the supported `sent` or `failed_permanent` resolution.

**Initial actual (before fix):**

The backend queue has `resolveUncertain()`, but no authenticated API, CLI, or dashboard calls it. The health snapshot exposes only an uncertain-job count. The runbook describes verification and manual reconciliation but does not provide an executable operator workflow.

**Steps to reproduce:**

1. Cause a send to become `uncertain`.
2. Inspect the documented operator surface and health snapshot.
3. Observe that no supported interface exposes the job for resolution or invokes the resolver.

**Evidence:**

At the initial tested commit, the phase audit recorded this as R6-C and explicitly said failed-job requeue did not resolve it; it was a distinct limitation, not a feature supplied by the R7 dead-letter methods.

**Initial required action:** Before production operations depend on uncertain-send recovery, provide a protected resolution workflow or explicitly accept that uncertain jobs can remain unresolved. The local CLI was subsequently implemented and passed the retest below; authenticated remote API/dashboard access remains out of scope.

**Retest outcome (2026-11-28): PASS**

- **Commit tested:** `ce1a4cc83d578361e5daf7c760b943dd363b831f` (documentation reference: `81b379f`; see the [BUG-02 fix log](../fixes/2026-11-28_remediation-fix-uncertain-operator-cli.md)).
- Ran the actual `ops:uncertain` CLI against a newly created temporary SQLite database seeded only with synthetic uncertain jobs.
- `list` returned both jobs with operational metadata and omitted synthetic message text and raw error text.
- Resolved one job as `sent` with an outgoing message ID and one as `failed_permanent`; queried SQLite afterward and verified job state, attempt state, and two audit events containing operator/evidence metadata.
- Invalid status and mismatched job confirmation were rejected before database access.
- The CLI help smoke test, typecheck, and focused delivery suite (35 tests) passed.
- **Limitations:** No live WhatsApp delivery evidence or production host authorization was tested. The CLI relies on OS/database file access controls; users with database write access can bypass it.

### BUG-03 — Recovery does not establish that persisted media is readable

- **Severity:** Medium — recovery reliability / availability
- **Category:** Reliability / Data
- **Location:** [`announcement-pipeline.ts`](../../../src/ingestion/announcement-pipeline.ts#L419), [`dispatcher.ts`](../../../src/delivery/dispatcher.ts)

**Expected:**

Interrupted image work with unreadable media should be held with a safe diagnostic rather than queued for terminal delivery failure. Unexpected filesystem errors should have an explicit recovery policy that does not silently strand service startup.

**Initial actual (before fix):**

Recovery checks `stat()` for a regular, nonempty file but does not open it. A file that passes `stat()` but cannot be read can still be queued; the dispatcher's later `readFile()` failure is classified as permanent. Filesystem errors other than `ENOENT` during recovery propagate and can fail application startup.

**Steps to reproduce:**

1. Persist an interrupted image announcement referencing a regular, nonempty but unreadable file.
2. Run interrupted recovery.
3. Observe that the work can be queued before the dispatcher discovers the read failure.

**Evidence:**

The initial re-audit identified this residual; POSIX permission behavior was not independently exercised on Windows. The original missing-media tests did not cover unreadable-file behavior.

**Initial required action:** Define the filesystem error policy and add platform-appropriate tests before treating image recovery as fully closed. The fix was implemented and independently retested below.

**Retest outcome (2026-11-28): PASS**

- **Workspace under test:** `47a16e9cbeec81b10e599bbdaa23d47dbf551923`, including fix commit `76ee4c4bc57fb3a016d47e8813c0dd5650260a7a`.
- The ingestion recovery suite exercised readable temporary media and missing paths through the real filesystem check.
- A deterministic synthetic `EACCES` from the media-check boundary was held as `held_validation_failed`, created no delivery jobs, emitted the safe code `MEDIA_FILE_UNREADABLE`, and did not stop recovery of a subsequent valid image.
- **Limitations:** Native filesystem permission denial was not exercised on Windows; the permission failure was injected deterministically. The read-only open is a preflight and cannot prevent a later file change.

## 5. Final Assessment

**Status:** FAILED for release readiness; BUG-01, BUG-02, and BUG-03 retests passed

**Summary:**

The initial QA run tested commit `a0366056c15cd08b928e582fc87020579e1c1074`. Independent retests of BUG-01 and BUG-03 passed at workspace commit `47a16e9cbeec81b10e599bbdaa23d47dbf551923`; BUG-02 passed at implementation commit `ce1a4cc83d578361e5daf7c760b943dd363b831f`. Release readiness remains failed because live-provider and other out-of-scope checks remain blocked.

**Required action:**

Keep live-provider, replay, and process-level verification gated on authorized controlled environments. BUG-02's local CLI workflow is not an authenticated remote API or dashboard.

**Remaining risks and limitations:**

- R6-D is an accepted but unenforced memory risk: Baileys downloads image buffers before the configured size check, and queue bounds are item-count based rather than byte based. The adapter also downloads group images before downstream source-group filtering.
- R6-E restart/queue-saturation recovery still depends on Baileys replay behavior; live replay was not verified.
- No live WhatsApp Community membership, send permission, actual send acknowledgment, or provider behavior was verified.
- Prompt-safety checks are structural/mocked, not model-evaluated. Provider retention, training, and regional-processing terms must be reviewed before real group content is enabled.
- The prior phase audit records an unresolved Zod 3 security advisory; `npm audit` was not run for this QA, so current advisory status is unverified.
- Historical event-log rows are not retroactively filtered; do not expose them through a future audit browser without a review/redaction decision.
- Shutdown logic has deterministic injected tests, but real OS signal delivery and process termination were not exercised in a subprocess.

---

# Retest History

### BUG-02 — Uncertain delivery operator CLI retest

- **Date:** 2026-11-28
- **Commit:** `ce1a4cc83d578361e5daf7c760b943dd363b831f`
- **Result:** PASS for the local CLI workflow. Overall release assessment remains FAILED pending other blocked release checks.
- **Commands/checks:** `npm run --silent ops:uncertain -- --help`; `npm test -- tests/unit/phase5-delivery-queue.test.ts`; `npm run typecheck`; actual `list`, `resolve --status sent`, and `resolve --status failed_permanent` invocations against a temporary synthetic SQLite DB; invalid status and mismatched confirmation CLI invocations.
- **State verification:** SQLite inspection confirmed terminal job statuses, matching attempt statuses, outgoing ID persistence for `sent`, and operator/evidence audit metadata for both resolutions. The temporary DB was removed after testing.
- **Test-run note:** The focused suite timed out twice in an unrelated image-cache test while other commands were running concurrently. That test passed when run alone, and the full focused suite then passed sequentially (35/35); no implementation change was made in response.
- **Not covered by this BUG-02 retest:** BUG-01, BUG-03, live WhatsApp behavior, and production host access controls.

### BUG-01 — Missing outgoing ID after resolved send

- **Date:** 2026-11-28
- **Workspace under test:** `47a16e9cbeec81b10e599bbdaa23d47dbf551923`; fix commit `368a8b94cc42572af15bf6853fa3d087249d4018`.
- **Result:** PASS. The adapter classifies the resolved no-ID result as ambiguous; the delivery path records `uncertain` and does not retry.
- **Command:** `npm test -- tests/unit/baileys-error-boundary.test.ts tests/unit/phase5-delivery-queue.test.ts tests/unit/phase3-ingestion.test.ts`
- **Checks:** Adapter missing-ID behavior, retry decision, dispatcher attempt/job state, and single-send assertion all passed.
- **Not tested:** Live provider acknowledgment or actual WhatsApp delivery.

### BUG-03 — Interrupted media recovery readability

- **Date:** 2026-11-28
- **Workspace under test:** `47a16e9cbeec81b10e599bbdaa23d47dbf551923`; fix commit `76ee4c4bc57fb3a016d47e8813c0dd5650260a7a`.
- **Result:** PASS for synthetic recovery checks. Readable temporary media recovered; missing and injected unreadable media were held; an injected `EACCES` did not abort later recovery work.
- **Command:** `npm test -- tests/unit/baileys-error-boundary.test.ts tests/unit/phase5-delivery-queue.test.ts tests/unit/phase3-ingestion.test.ts`
- **Additional check:** `npm run typecheck` passed.
- **Not tested:** Native POSIX permission denial, live media storage, or races where media becomes unreadable after the preflight.
