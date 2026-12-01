# Remediation Phase Audit Log (R1–R8)

**Review date:** 2026-11-28
**Reviewed through:** R7 Final Polish implementation commit `85cbf29`, its post-audit follow-up fixes, and the follow-up re-audit, following the R6 and pre-R7 reliability-foundations reviews
**Document status:** Ongoing; R1–R7 and the pre-R7 reliability-foundations follow-up are recorded, with further phase audits to be appended after review.
**Review type:** Consolidated implementation review from this development session; this is not an independent QA sign-off.

## Executive Summary

The R1–R6 changes address the core issues identified in the remediation plan.
Two safety findings surfaced during the R1/R2 reviews and were fixed before
those phases were considered complete. The R3 structural review found no
regression against its stated acceptance criteria. The R4 implementation
passed its focused and full-suite verification, but the review found a
documentation conflict that should be corrected and operational follow-ups
around restore procedures and retention scheduling. R5's core acceptance
criteria passed synthetic verification; its review surfaced an existing
high-severity Zod advisory, a deprecated schema-generation dependency, and
operational limits around usage retention and process-local rate state. R6's
specified ingestion/delivery boundary, queue, recovery, and media-error
behaviors passed the full synthetic test suite and typecheck; its review
records the risks of time-bounded content suppression and the lack of an
operator-facing resolution interface.

No live provider or production data was used for R5 or R6 verification. No
production database, WhatsApp account, authentication state, or private
operational data was accessed.

The R7 implementation addresses the planned logger conversion, event-detail
filtering, shutdown control, reconnect bound, caption handling, and
language-order duplication. Its full suite, typecheck, build, and source
console search pass. The initial R7 audit identified follow-ups for unexpected
AI errors, interrupted `IMAGE_CAPTION` media, and bootstrap logger setup.
Those fixes now log thrown AI failures at the pipeline boundary, preflight
persisted media, and keep bootstrap logging valid before configuration
validation. The follow-up re-audit confirms the AI and startup fixes; it finds
that the media preflight still proves file metadata rather than read access,
and notes that provider status is no longer included in the Pino failure log.

The pre-R7 reliability-foundations follow-up (`18f5841`) closes the attempt
history/requeue collision and adds repository-boundary event-detail filtering
and bounded shutdown drains. Review of the committed changes found no
demonstrated data-loss or duplicate-send regression in those paths. Remaining
risks are that event string values are syntax-checked rather than constrained
to known code vocabularies, historical event rows are unchanged, the dead-letter
methods have no operator-facing API/UI, and process-level signal/forced-exit
behavior has not been exercised by a subprocess test. These boundaries are
mapped below to the R7 and admin-panel work rather than treated as completed.

## Phase R1 — Critical Foundation Fixes

**Review outcome:** The phase met its startup-order and recovery goals after a
startup-failure cleanup issue was found and fixed.

### Finding R1-A — Startup failure could leave resources active

- **Severity:** High
- **Status:** Resolved
- **Finding:** If startup failed after handlers or resources were initialized,
  the adapter/database could remain active. Retrying the same application
  instance could register duplicate handlers because the adapter interface
  does not support handler unsubscription.
- **Resolution:** Failed startup now disconnects the adapter, closes the
  database, and prevents reusing that application instance. A new instance is
  required after startup failure.
- **Evidence:** [R1 implementation log](../logs/dev/2026-11-26_phase-R1-critical-foundation-fixes.md);
  commits `85a4b5d` and `8d1cf8c`.

### Other R1 review conclusions

- Constructor-time database I/O was removed; startup now owns initialization.
- Dispatch waits for adapter connection, migration discovery is sorted and
  automatic, and announcement reconciliation does not assume four delivery
  jobs.
- Focused tests cover constructor behavior, lifecycle ordering, recovery, and
  migration discovery.

## Phase R2 — Dependency Injection and Service Wiring

**Review outcome:** The dependency and configuration changes met the plan after
a fail-open configuration edge case was corrected.

### Finding R2-A — Invalid kill-switch input could silently disable the switch

- **Severity:** Medium
- **Status:** Resolved
- **Finding:** A permissive string-to-boolean transform would map any value
  other than `"true"` to `false`. A typo could therefore silently disable the
  emergency broadcast stop.
- **Resolution:** The input is constrained to `"true"` or `"false"` before
  being transformed to a boolean. Invalid values fail configuration parsing.
  A rejection test was added, and the safety rationale was documented.
- **Evidence:** [R2 implementation log](../logs/dev/2026-11-26_phase-R2-dependency-injection.md);
  commits `ae7d850`, `4d012e2`, and follow-up documentation commits.

### Other R2 review conclusions

- Optional application dependencies are wired through the composition root;
  safe configuration logging excludes the AI API key.
- The single-ingestion concurrency constraint is documented rather than
  relaxed without evidence.
- The boolean config type requires direct `EnvConfig` construction sites to
  pass a boolean; environment-variable values remain strings and are parsed.

## Phase R3 — God Object Decomposition

**Review outcome:** No regression or unmet written R3 acceptance criterion was
identified in the post-implementation review.

- Delivery event logging, attempt tracking, and announcement reconciliation
  were extracted into focused collaborators.
- Ingestion gates and announcement processing were separated from the FIFO
  orchestrator. The application composition root supports injection of the
  extracted components.
- The line-count requirements were met: `queue.ts` was 136 lines and
  `message-ingestor.ts` was 103 lines at the phase verification.
- **Residual follow-up, not an R3 blocker:** The refactor was intentionally
  structural. It did not resolve pre-existing ingestion-to-delivery coupling
  or behavior/reliability findings assigned to later phases. The review also
  retained image-only interrupted-recovery behavior and FIFO sort performance
  as separate follow-up areas rather than changing behavior during R3.
- **Evidence:** [R3 implementation log](../logs/dev/2026-11-27_phase-R3-god-object-decomposition.md);
  implementation commit `a7fe3b1` and documentation commit `eebe34c`.

## Phase R4 — Database and Data Integrity

**Review outcome:** The implementation addresses the main R4 database findings
and passed focused review verification. The following items remain for
documentation or operational follow-up.

### Finding R4-A — Architecture documentation contradicts retention behavior

- **Severity:** Medium
- **Status:** Open documentation follow-up
- **Finding:** The canonical [architecture document](../architecture.md#L932)
  still says retention runs on startup and describes pruning ignored rows from
  `source_messages`. R4 removed startup retention and now prunes old event
  logs and old terminal announcements. The [operations runbook](../operations-runbook.md)
  reflects the new behavior, so the two operational documents disagree.
- **Impact:** Maintainers and operators may rely on the wrong schedule or
  retention description.
- **Recommendation:** Update the architecture retention section to match the
  implemented daily-only schedule and actual row/media retention rules.

### Finding R4-B — Retention cadence is process-lifetime based

- **Severity:** Low
- **Status:** Operational risk / follow-up
- **Finding:** Retention is driven by a 24-hour `setInterval` started after
  application startup ([app.ts](../../src/app.ts#L131)). Its first run is 24
  hours after each start, and the timer is reset on restart.
- **Impact:** Repeated restarts less than 24 hours apart can postpone retention
  indefinitely. This is not a startup-deletion violation; it is a scheduling
  guarantee limitation.
- **Recommendation:** If calendar-daily execution must be guaranteed, use a
  persistent schedule or a dedicated service timer while preserving the rule
  that pruning does not run as part of startup.

### Finding R4-C — Backup restore is not demonstrated end to end

- **Severity:** Medium
- **Status:** Operational follow-up
- **Finding:** Tests verify that a pre-migration snapshot contains the previous
  database state, and the migrator logs its path. The runbook says to restore
  through the approved deployment procedure but does not document concrete
  restore steps or evidence from a restore test.
- **Impact:** The snapshot provides a recovery artifact, but operators have not
  demonstrated the full rollback path, including safe handling of SQLite
  sidecar files.
- **Recommendation:** Document and test restoration on a disposable database
  before depending on the backup as the migration rollback procedure.

### Finding R4-D — Some retained work has no automatic expiry

- **Severity:** Low
- **Status:** Intentional safeguard; policy follow-up
- **Finding:** `partial_failure` announcements are explicitly retained because
  they may require reconciliation. Their associated records and referenced
  media can therefore remain indefinitely.
- **Impact:** Retention does not strictly bound storage for unresolved
  partial-failure work.
- **Recommendation:** Keep the safeguard. Define a later archival or
  post-reconciliation policy rather than deleting unresolved delivery state.

### Finding R4-E — Query-plan test duplicates the poll SQL

- **Severity:** Low
- **Status:** Test-maintenance follow-up
- **Finding:** The index test runs `EXPLAIN QUERY PLAN` against a SQL copy in
  the test rather than obtaining the query from `DeliveryJobRepository`.
- **Impact:** It verifies that the current equivalent query can use the index,
  but a future change to `pollNext()` could leave the test exercising stale
  SQL.
- **Recommendation:** Keep the query-plan assertion coupled to the
  repository-owned query, or add a test that verifies the repository query
  plan directly.

### Other R4 review conclusions

- The migration is additive; the poll index is confirmed in the query plan.
- Retention protects active/held/partial-failure announcements and referenced
  media; tests cover cascades and 1,000 old event rows.
- Pre-migration snapshots use SQLite `VACUUM INTO`; in-memory databases are
  warned and skipped because they have no file to snapshot.
- The schema has no `failed` announcement status. Not pruning a hypothetical
  `failed` status avoids inventing a schema value; `partial_failure` remains
  protected as required.
- Backups accumulate across future migrations. No rotation policy was
  authorized; monitor disk use and define a policy before adding automatic
  deletion.
- **Evidence:** [R4 implementation log](../logs/dev/2026-11-27_phase-R4-database-data-integrity.md);
  commit `ecd22ab`.

## Phase R5 — AI Pipeline Hardening

**Review date:** 2026-03-26
**Review outcome:** The R5 implementation addresses the specified schema,
provider parsing, retry, prompt-safety, normalization, token-usage, and request
throttling criteria. Developer verification passed; independent Tester QA and
live-provider verification remain outstanding.

### R5 implementation review

- The Gemini JSON Schema is generated from `TranslationResponseSchema` with
  OpenAPI 3 nullable fields. Gemini JSON is parsed and Zod-validated at the
  provider boundary; the result type keeps translation data separate from
  usage metadata.
- Provider retries are configurable and use exponential backoff with jitter.
  URL-validation regeneration defaults to two retries. The configured
  `AiProcessor.process()` path is shared by ingestion and interrupted-work
  recovery, so each actual provider attempt passes through the same token
  bucket.
- The fixed system instruction is separate from user content. Content and
  bounded context are JSON-encoded in `<user_context>`, with `<` escaped to
  prevent user text from closing the delimiter. URL mismatch diagnostics no
  longer echo source URLs into ordinary logs.
- Gemini token metadata is logged per response and stored in
  `AI_TOKEN_USAGE` events with running UTC daily totals. Mock-provider calls
  do not create fabricated usage events.
- Deterministic tests cover schema generation, provider parsing, malformed
  output, retry calculations, validation retry limits, prompt delimiter
  injection, source normalization, daily usage accumulation, 15 concurrent AI
  requests, and 11 interrupted recoveries through the same rate limiter.
- **Evidence:** [R5 implementation log](../logs/dev/2026-03-26_phase-R5-ai-pipeline-hardening.md).
  Full suite: 13 files / 114 tests passed; typecheck and build passed.

### Finding R5-A — Existing Zod 3 dependency has a high-severity advisory

- **Severity:** High
- **Status:** Open dependency-security follow-up; not introduced by R5
- **Finding:** `npm audit --omit=dev --json` reports
  `GHSA-mrhx-c7xc-m3w5` for the installed Zod 3 dependency, describing memory
  exhaustion while validating oversized constrained collections. The audit
  reports a fix on Zod 4.6.7, which is a major-version upgrade.
- **Impact:** Runtime validation processes untrusted configuration and
  provider responses. The exact practical exposure depends on the validation
  paths and input limits, but the high advisory should be explicitly resolved
  or accepted before production release.
- **Recommendation:** Schedule a separately scoped Zod 4 compatibility and
  regression review. No major dependency migration was made without
  authorization in R5.
- **2026-11-27 recheck:** `npm audit --omit=dev --json` still reports one high
  advisory for the installed `zod@3.25.76` (`GHSA-mrhx-c7xc-m3w5`), with the
  reported fix at `zod@4.6.7`. No dependency change was made during this audit.

### Finding R5-B — Required schema generator is deprecated upstream

- **Severity:** Medium
- **Status:** Maintenance follow-up
- **Finding:** The approved R5 plan required `zod-to-json-schema`; the installed
  package README states it will no longer be actively maintained after
  November 2025 and recommends Zod 4's native JSON Schema generation.
- **Impact:** Future fixes and compatibility updates for the generator may not
  be available. The dependency is currently compatible with the project's
  Zod 3.25.76 schema and its generated Gemini shape is covered by tests.
- **Recommendation:** Consider adopting Zod 4's native schema generation as
  part of the same separately authorized major-version migration noted in
  R5-A.

**Follow-up resolution — 2026-12-01:**

- **R5-A resolved for production dependencies:** Zod is now `4.6.7`.
  `npm audit --omit=dev --json` reports zero production dependency
  vulnerabilities.
- **R5-B resolved:** The application now derives the Gemini-facing OpenAPI
  3.0 schema with Zod's native `z.toJSONSchema()` and no longer directly
  depends on `zod-to-json-schema`. A focused regression test confirms the
  nullable translation fields and response schema structure are preserved.
- **Remaining security follow-up:** The full `npm audit --json` still reports
  vulnerabilities in development-only Vitest dependencies
  (`vitest`, `@vitest/mocker`, and `tinypool`). They were not changed as part
  of this production Zod remediation and should be handled separately.
- **Verification:** 139 tests passed across 15 files; typecheck and build
  passed. No live Gemini request was made.

### R5-C — Rate-limit state is process-local

- **Severity:** Low
- **Status:** Known limitation under the single-instance architecture
- **Finding:** Token-bucket state lives in each `AiProcessor` instance and is
  reset when the process restarts.
- **Impact:** A restart or multiple processes can each consume their own
  initial burst. The current deployment direction is one application
  instance, and the R5 plan requested a simple in-process limiter.
- **Recommendation:** If deployment becomes multi-process or strict
  cross-restart quotas are required, persist or centralize limiter state.

### R5-D — Usage history and spend guard are intentionally limited

- **Severity:** Low
- **Status:** Follow-up / optional feature not implemented
- **Finding:** Daily cumulative token totals are stored in `event_logs`, whose
  records are subject to `DATA_RETENTION_DAYS` (currently 14). No monthly cost
  calculation or daily budget guard was added; the budget guard was optional
  in the R5 plan.
- **Impact:** Historical totals are not durable beyond event retention, and
  usage logging does not itself stop spending.
- **Recommendation:** Confirm whether longer-term cost reporting or an
  application-level budget stop is required before enabling production
  Gemini processing.

### R5-E — Prompt safety verification is structural, not model-evaluated

- **Severity:** Low
- **Status:** Tester follow-up
- **Finding:** Synthetic tests verify JSON encoding, escaped delimiters, and
  separate system instructions. No live Gemini prompt-injection evaluation
  was performed.
- **Impact:** The tests prove prompt construction and provider request shape,
  not that a model will always resist adversarial content.
- **Recommendation:** Have the Tester run the approved synthetic prompt
  injection evaluation set without using production WhatsApp data. Review
  provider retention and regional-processing terms before enabling real data.

### R5 follow-up audit — 2026-11-27

**Build under review:** `dev` HEAD `fa61639`; R5 implementation commit
`fb27e7b`.
**Review type:** Second-pass implementation audit; not independent Tester QA.
**Scope:** Re-reviewed `AiProcessor`, its rate limiter/provider/accounting
boundaries, the R5 plan and architecture contracts, and the existing R5 tests.

The implementation continues to enforce provider schema validation, bounded
retries, prompt/data separation, normalized URL validation, and common rate
limiting for normal processing and interrupted-work recovery. No new
translation correctness or routing defect was identified in this pass.

**Re-verification:**

- **Passed:** `npm test -- tests/unit/remediation-r5.test.ts` — 1 file, 9 tests.
- **Dependency audit:** `npm audit --omit=dev --json` — 1 high, 0 critical
  production dependency advisories; the Zod advisory described in R5-A remains.
- **Not rerun:** Full test suite, typecheck, and build. No live Gemini calls or
  production data were used.

#### Finding R5-F — Token bucket permits a full-minute burst

- **Severity:** Medium
- **Status:** Policy clarification / operational risk; not a deviation from
  the plan's token-bucket implementation or its 15-request test.
- **Finding:** The limiter starts with `AI_RATE_LIMIT_RPM` available tokens.
  At the default of 10, ten simultaneous calls can pass immediately; the
  eleventh waits about six seconds. This limits the sustained average rate,
  but it is not a strict rolling-window ceiling of ten calls in every
  60-second interval.
- **Impact:** If the provider applies a strict per-minute quota or a lower
  burst/concurrency quota, the initial burst may still produce `429` responses
  and trigger retries. The existing test verifies that requests 11–15 wait;
  it does not assert that the first ten are paced.
- **Recommendation:** Before live use, confirm the applicable provider quota
  semantics. If ten per rolling minute is a hard ceiling, use a sliding-window
  limiter or a smaller separately defined burst capacity and test its boundary.

#### Finding R5-G — Token records do not identify the model/prompt revision

- **Severity:** Low
- **Status:** Observability follow-up
- **Finding:** `AI_TOKEN_USAGE` records include the entity, an attempt number,
  and token counts, but not provider/model identity or a prompt version/hash.
  The attempt number is local to each `generateWithRetry()` invocation and
  restarts for validation regenerations, so multiple provider calls for one
  message can carry the same attempt value.
- **Impact:** If the configured provider, model, or prompt changes, historical
  usage is harder to attribute and reproduce. Event ordering still provides
  some context, and the current deployment uses a single configured provider
  and model.
- **Recommendation:** Add safe provider/model and prompt-version metadata plus
  a unique provider-request or generation sequence identifier to usage logs.
  Do not include prompt contents or message text.

**Second-pass assessment:** The focused R5 tests pass, but production readiness
still depends on the open Zod advisory decision, independent Tester QA, provider
quota confirmation, and the previously recorded live-provider/privacy review.

## Phase R6 — Ingestion Pipeline Improvements

**Review date:** 2026-11-27
**Review outcome:** The R6 implementation meets the planned code-level
acceptance criteria and passes the complete test suite and typecheck. This is
an implementation review, not independent Tester QA or live WhatsApp
verification.

### R6 implementation review

- Ingestion emits the shared `AnnouncementReadyPayload`; `src/app.ts` wires
  that callback to `DeliveryQueue.persistAnnouncement`. The ingestion
  orchestrator has no delivery-module import.
- Pending items are inserted in stable `(timestampMs, arrivalSeq)` order.
  The waiting queue is bounded, rejects excess work with a warning, and
  records depth in trace metadata. The configured limit excludes the
  in-flight item, matching the plan's `pendingQueue.length` rule.
- The source media buffer remains unchanged. Processed results release their
  buffer through a cloned object, and content hashes are computed from the
  media bytes before persistence. Tests cover source-buffer identity and
  image hash formulas.
- Content-hash deduplication remains global as specified, with timestamps
  bounded on both sides of the incoming message so an out-of-window future
  timestamp cannot create a false match.
- Interrupted `IMAGE_ONLY` announcements are requeued only when the persisted
  media file is available. Missing files produce a warning, no jobs, and a
  `held_validation_failed` status because the current status model has no
  media-specific hold state.
- `MediaSizeExceededError` now warns and skips only the offending upsert item;
  later valid messages in the same batch continue.
- `DeliveryQueue.resolveUncertain()` accepts only `sent` or `failed_permanent`.
  The job transition, resolution event, and announcement reconciliation are
  transactional. Tests cover both outcomes, invalid transitions, and
  rollback if event logging fails.
- **Evidence:** full `npm test` — 13 files / 120 tests passed;
  `npm run typecheck` passed. No live WhatsApp account, model provider, or
  production data was used.

### Finding R6-A — Time-bounded content-hash deduplication can suppress a distinct notice

- **Severity:** Medium
- **Status:** Known policy risk; implemented as explicitly specified by R6
- **Finding:** The content-hash lookup is global across source groups and
  suppresses a message when a matching hash exists within the configured
  timestamp window. This may reject a legitimate repeat or an identical
  announcement submitted to two configured source groups.
- **Impact:** A time-bounded fingerprint reduces duplicate work but cannot
  distinguish a retransmission from a distinct event with identical content.
  The project reliability guidance otherwise treats a content fingerprint
  only as a secondary similarity signal, not sufficient identity by itself.
- **Recommendation:** Before increasing the window or adding source groups,
  decide whether deduplication should be scoped by `chat_jid` and/or limited
  to stronger retransmission evidence. Retain the current 60-second default
  only as the narrow R6 behavior requested by the remediation plan.

### Finding R6-B — Missing image media uses a validation hold status

- **Severity:** Low
- **Status:** Safely handled; schema semantics follow-up
- **Finding:** Interrupted image-only work with a missing media file is held
  using `held_validation_failed`, although the failure is media availability,
  not translation validation.
- **Impact:** The work is not silently discarded or queued with an unusable
  path, but dashboards and reports cannot distinguish the cause by status
  alone. A warning log identifies the specific recovery condition.
- **Recommendation:** If operators need separate remediation actions, add a
  dedicated held-media status in a future schema phase with migration and
  lifecycle tests.

### Finding R6-C — Uncertain resolution has no operator-facing surface yet

- **Severity:** Low
- **Status:** Integration follow-up
- **Finding:** The public `DeliveryQueue.resolveUncertain()` method is
  callable by backend code through the application queue, but this repository
  does not yet expose an authenticated dashboard action or standalone CLI
  workflow.
- **Impact:** The state transition and audit event are implemented, but an
  operator must currently invoke the backend method through an integration
  rather than a supported user-facing workflow.
- **Recommendation:** Add a protected admin/CLI entry point in the authorized
  interface phase. Require the operator to verify the remote outcome before
  resolving; never add an automatic resend from `uncertain`.

**Second-pass assessment:** The full synthetic regression suite and typecheck
pass. Independent Tester QA and the follow-up decisions above remain necessary
before production release.

## Cross-Phase Verification and Release Limits

The phase development logs record the implementation-time checks:

| Phase | Recorded verification |
|---|---|
| R1 | Full suite: 9 files, 90 tests; typecheck passed. |
| R2 | Full suite: 10 files, 94 tests; typecheck passed. |
| R3 | Full suite: 11 files, 100 tests; typecheck and build passed. |
| R4 | Full suite: 12 files, 104 tests; typecheck and build passed. |
| R5 | Full suite: 13 files, 114 tests; typecheck and build passed. |
| R6 | Full suite: 13 files, 120 tests; typecheck passed. |

During the R4 review, the focused R4 and end-to-end tests were rerun: 2 files,
10 tests passed; typecheck passed. The full suite/build were not rerun as part
of that separate review.

Earlier R1/R2 release-readiness work also found a branch-divergence concern;
the `dev` branch was subsequently synchronized with `master` at merge commit
`ce713cb`. That historical branch concern is not an open R1–R4 code finding.
Passing synthetic tests and builds do not constitute live WhatsApp or
production-database validation.

## Recommended Follow-up Order

1. Resolve or formally accept the high-severity Zod dependency advisory and
   decide whether to migrate away from the deprecated schema generator.
2. Correct the stale retention description in `docs/architecture.md`.
3. Document and exercise database backup restoration on a disposable database.
4. Decide whether the current restart-relative daily timer is sufficient.
5. Couple the query-plan test to the repository's actual poll query.
6. Define a safe archival policy for reconciled `partial_failure` work if
   indefinite retention becomes an operational concern.
7. Decide whether production AI usage requires longer-lived cost reporting or
   a daily token-budget guard.
8. Revisit the 60-second global content-hash suppression policy before
   increasing the dedup window or configuring more source groups.
9. Provide an authenticated operator/CLI workflow for resolving uncertain
   deliveries, with explicit remote-outcome verification.

The [remediation plan](./remediation-plan.md) remains authoritative for phase
scope and acceptance criteria; this report records review findings and their
disposition.

## Independent Post-Implementation Audit — R6

**Review target:** commit `e317220`

**Scope:** Independent review of R6 against its plan, architecture, reliability
and adapter boundaries, with attention to operational consequences and
downstream contracts. This section supplements rather than replaces the
implementation-time R6 review above.

**Independent verification:** `npm test` — 13 files / 120 tests passed;
`npm run typecheck` passed. No live WhatsApp account or production data was
used. These checks do not exercise process-crash recovery, memory pressure,
or a real adapter retry/replay path.

### Finding R6-D — Media size and queue limits do not bound memory use

- **Severity:** High
- **Disposition:** Accepted risk by the project owner.
- **Finding:** Baileys downloads image bytes in `BaileysWhatsAppAdapter.handleUpsert()`
  before `normalizeUpsert()` enforces `MAX_MEDIA_BYTES`. The default limit is
  10 MiB, while `MAX_INGESTION_QUEUE_SIZE` defaults to 100 items. Each queued
  item retains its media buffer until it is processed, so the pending queue
  alone can retain roughly 1,000 MiB of image bytes at those defaults. The
  limit is item-count based, not byte based. There is also an in-flight
  retention gap: `MessageIngestor.process()` passes a buffer-free clone to the
  pipeline, but `drainQueue()` still holds the original `item.message` while
  awaiting processing.
- **Impact:** A burst of large images can cause substantial resident-memory
  growth or process termination. The post-download size check does not protect
  memory or bandwidth from oversized media.
- **Acceptance:** The owner accepts the theoretical waiting-queue payload
  capacity of about 1 GiB at defaults (100 items x 10 MiB), based on the
  expected 5–10-message burst size. This is an operational expectation, not a
  measured guarantee; the queue limit excludes the in-flight item and
  adapter-side downloads. A source comment records this tradeoff.

### Finding R6-E — Backpressure and process failure can lose unpersisted input

- **Severity:** High
- **Disposition:** Restart-loss risk accepted subject to the Baileys replay
  assumption; queue-full recovery remains provider-dependent.
- **Finding:** Queue-full admission resolves with `{ accepted: false,
  reason: 'queue_full' }`, but `MessageIngestor.attach()` discards that result.
  The adapter therefore sees a fulfilled handler and has no retry/replay signal.
  In addition, accepted items remain only in the in-memory queue until
  `IngestionGatekeeper.evaluate()` persists them after dequeue; a process
  failure while they wait loses those queued items. The current startup path
  has no durable ingestion-queue recovery for them.
- **Impact and assumption:** The owner assumes Baileys replays missed offline
  source messages through `messages.upsert` after reconnect, allowing a
  restart-lost queued message to be ingested later; stable source-message
  identity is expected to make replay idempotent. This behavior has not been
  verified against a live session. A `queue_full` rejection while the socket
  remains connected does not itself trigger reconnect or durable replay, so
  its recovery remains dependent on provider behavior.
- **Recommendation:** Verify offline replay for the deployed Baileys version
  before relying on it operationally. Keep the queue-full limitation visible;
  the replay assumption is not a local retry guarantee.

### Finding R6-F — Manual uncertain resolution is not reflected in attempt history

- **Severity:** Medium
- **Finding:** `DeliveryQueue.resolveUncertain()` updates the delivery job,
  logs the state change, and reconciles the announcement, but does not attach
  the resolution to its `delivery_attempts` record. The attempt remains
  `uncertain` after the job is resolved. The resolver also has no parameter
  for an outgoing message ID when an operator confirms `sent`.
- **Impact:** Job and attempt history can communicate different resolution
  states, and a known outgoing ID cannot be recorded through this resolution
  path. Keeping the original attempt outcome as “uncertain” may be historically
  accurate, but the schema/API currently provides no linked resolution detail
  for consumers to distinguish “still unresolved” from “resolved manually.”
- **Recommendation:** Preserve the original attempt observation, but persist
  explicit resolution metadata (including an outgoing ID when known) and
  expose it consistently to future operational consumers.

### Finding R6-G — Operator documentation contradicts the safe resolver contract

- **Severity:** High (future integration hazard)
- **Disposition:** Corrected in the architecture and admin-panel phase-plan
  documents.
- **Finding at audit time:** R6's resolver accepts only `sent` or
  `failed_permanent`, but `docs/architecture.md` and
  `docs/admin_panel_architecture_phased_execution_plan.md` still describe
  resetting an `uncertain` job to `pending`.
- **Impact:** A dashboard or CLI implemented from those documents could
  re-send a message that WhatsApp already accepted, violating the
  no-blind-retry invariant and creating duplicate broadcasts. No such
  operator action is implemented by this R6 code.
- **Resolution:** Both operator-facing documents now restrict uncertain
  resolution to a verified `sent` or `failed_permanent` outcome. An uncertain
  job is never reset to `pending`.

### Finding R6-H — Missing media recovery is not resumable through the recovery API

- **Severity:** Medium
- **Finding:** When an interrupted `IMAGE_ONLY` announcement has no available
  media file, recovery changes it to `held_validation_failed`. The recovery
  query selects only `processing` announcements, so restoring the file later
  does not make that announcement eligible for another `recoverInterrupted()`
  pass. Separately, `isAvailableMediaFile()` rethrows filesystem errors other
  than `ENOENT`; because recovery runs during `Application.start()`, such an
  error can fail startup and mark that application instance as startup-failed.
- **Impact:** A temporary media outage can leave work stranded without an
  implemented retry path, while a permissions or I/O error can prevent the
  service from starting.
- **Recommendation:** Define a resumable media-unavailable state and an
  explicit retry path. Classify non-`ENOENT` filesystem failures so they are
  visible and do not silently become “missing”; decide and document whether
  they should block service startup.

### Finding R6-I — Queue-depth tracing is not an operational depth gauge

- **Severity:** Low
- **Finding:** R6 records queue depth in per-message trace checkpoints and
  saturation warnings. It does not expose a current depth through
  `HealthMonitor`; the architecture's `fifoIngestionDepth` health field is
  absent from the implementation.
- **Impact:** Operators cannot inspect a live or stalled queue through the
  health snapshot. Trace checkpoints can show recent depth at dequeue, but do
  not provide a current gauge. The plan's telemetry requirement is partially
  met by trace data, but not as an aggregate health metric.
- **Recommendation:** Before relying on the documented health contract,
  expose a safe current queue-depth gauge and keep the architecture and
  implementation aligned.

### Independent release assessment

The earlier R6-A content-hash policy risk, R6-B media-hold status semantics,
and R6-C missing operator surface remain open. The independent pass confirms
the content-hash tradeoff and adds the recovery limitation in R6-H. The
project owner has accepted the R6-D memory tradeoff and the R6-E restart-loss
assumption described above. These dispositions do not establish
an enforced memory cap or prove provider replay behavior. In particular,
queue-full rejection while connected remains provider-dependent. R6-G is
corrected in the operator-facing documentation.

### R6 findings mapped to upcoming phases

The following mapping compares each finding with the current revised R7 tasks
in the [remediation plan](./remediation-plan.md). A broad phase title or a
potentially related test is not treated as a committed fix.

| Finding | Current plan coverage | Disposition |
|---|---|---|
| **R6-A — Global content-hash deduplication** | The revised R7 checklist does not specify changing the deduplication scope or policy. | **Not planned.** Decide whether identical content across source groups or separate legitimate notices may be suppressed. |
| **R6-B — Media absence represented as `held_validation_failed`** | The revised R7 checklist does not add a media-specific held state. | **Not planned.** Keep as an explicit schema/status decision. |
| **R6-C — No operator surface for uncertain resolution** | R7 adds failed-job visibility/requeue, but does not add an authenticated uncertain-resolution workflow. | **Not planned.** Do not treat failed-job requeue as resolving this finding. |
| **R6-D — Media downloads and item-count queue do not bound memory** | R7 does not add a pre-download size check, ingress byte budget, or release of the in-flight queue buffer reference. | **Accepted risk.** The delivery cache limit from the earlier plan is no longer in the revised R7 scope and would not fix ingress memory pressure. |
| **R6-E — Queue saturation/restart can lose unpersisted input** | R7's bounded shutdown wait covers active ingestion, but does not specify durable queue admission or provider replay verification. | **Restart assumption accepted; queue-full recovery remains provider-dependent.** Verify Baileys replay and keep the connected queue-full limitation explicit. |
| **R6-F — Resolution missing from delivery-attempt history** | R7 does not specify recording manual uncertain resolution or an outgoing ID. | **Not planned.** Add explicit resolution history and ID handling to a future authorized scope. |
| **R6-G — Docs allow uncertain-to-pending reset** | The revised R7 checklist explicitly requires correcting both operator-facing documents; the correction has been made in this update. | **Planned in R7 and completed early.** Keep uncertain resolution restricted to verified outcomes. |
| **R6-H — Missing-media recovery is not resumable; other filesystem errors can block startup** | R7 includes selected recovery-path tests but does not specify retrying held work after media restoration or handling non-`ENOENT` errors without losing service availability. | **Partially covered by tests only.** The recovery lifecycle and startup policy remain unspecified. |
| **R6-I — Queue depth is not a current health gauge** | The revised R7 checklist does not include periodic metrics or a current queue-depth health field. | **Not planned.** Align the architecture health contract with implementation or explicitly add a queue-depth gauge to a future scope. |

### Recommendation before proceeding

Proceed to the revised R7 phase. R6-D is an accepted resource tradeoff; R6-E's
restart-loss assumption is documented, with Baileys replay verification and
the connected queue-full limitation retained as operational caveats. R6-G is
corrected. R6-A, R6-B, R6-C, R6-F, and the uncovered portions of R6-H/R6-I
remain separate follow-ups and are not implicitly resolved by R7.

## Pre-R7 Reliability Foundations — Follow-up Audit

**Review date:** 2026-11-27
**Commit under review:** `18f58417834bcd8a871b59b8731fc4e151e0296e`
**Scope:** Per-job delivery-attempt history and failed-job requeue, event-detail
privacy filtering, and coordinated shutdown across dispatch, WhatsApp intake,
ingestion, retention, and SQLite.
**Review type:** Same-session implementation audit; not an independent QA sign-off.

### Overall assessment

The implementation addresses the three authorized cross-cutting risks without
changing message classification, routing, or the uncertain-send policy.
`delivery_jobs.attempts` remains a retry-budget counter, while attempt history
is allocated from persisted per-job history. Requeue is restricted to
`failed_permanent`, retains attempts, and is transactional with the
announcement-state update. Shutdown stops dispatch and drains sends before
disconnecting WhatsApp, then drains ingestion/retention before checkpointing
and closing SQLite. The R6 accepted-memory and Baileys-replay assumptions
remain assumptions; this follow-up does not enforce a byte-weighted queue cap
or prove provider replay behavior.

The full suite, typecheck, and build passed before the commit. The tests cover
multiple requeue cycles, safe event-detail filtering, ingestion timeout and
admission rejection, an in-flight send drain, and SQLite remaining available
while ingestion finishes. The committed development log also records that
signal-handler, forced-exit, and process-level logger-flush behavior was not
tested in a spawned process.

### Finding PRF-A — Allowed event-string values are not semantically constrained

- **Severity:** Medium (privacy-boundary hardening)
- **Finding:** `EventLogRepository` allowlists detail keys and checks several
  string values against a character/length pattern. That pattern does not
  establish that a value is a safe operational code: for example, a numeric
  phone-like string is valid for `errorCode`, `decision`, `from`, or `to`.
  Current call sites reviewed use internal error names, retry codes, and
  state values, so this audit did not identify a currently triggered
  source-content leak through those fields. However, the repository contract
  accepts arbitrary strings for them, leaving future or accidental callers
  able to persist a source-derived identifier under an approved key.
- **Impact:** The field allowlist materially reduces accidental payload
  logging, but its strongest privacy promise depends on all callers continuing
  to pass trusted values. A future adapter or dashboard integration could
  mistake a free-form value for a code and bypass the intended boundary.
- **Recommendation:** Use per-key bounded vocabularies or typed internal
  code/state unions where values are finite; retain narrowly validated IDs
  only where free-form identifiers are required. Add a synthetic test with
  phone-like and URL-like values in approved string fields.
- **Upcoming-phase mapping:** R7 explicitly includes event-detail allowlisting
  and safe-diagnostics verification, so strengthen that acceptance check
  before calling the logging work complete. This is not a request for a
  general-purpose PII masking framework.

### Finding PRF-B — Existing event rows are not retroactively filtered

- **Severity:** Medium (historical privacy exposure)
- **Finding:** Sanitization applies to new `EventLogRepository.append()`
  writes. Existing `event_logs.details_json` rows written before this commit
  are unchanged, and no migration or redaction procedure was added.
- **Impact:** A future audit-log browser or other reader may still expose
  sensitive values already persisted by older versions even though new writes
  are filtered. The risk depends on the contents and retention of the
  deployed database; no production database was inspected.
- **Recommendation:** Before enabling an operator-facing event-log browser,
  decide whether existing rows require a tested, backed-up redaction/migration
  or whether retention will expire them before exposure. Do not silently
  rewrite operational records.
- **Upcoming-phase mapping:** The current R7 plan filters new writes but does
  not include historical-row cleanup. The planned admin-panel audit browser
  makes this a pre-exposure decision; it is not solved by the repository
  allowlist.

### Finding PRF-C — Shutdown process guarantees lack process-level verification

- **Severity:** Medium (verification gap; no defect reproduced)
- **Finding:** Integration tests establish that active sends and ingestion
  drain before disconnect/SQLite close. They do not spawn the application to
  deliver `SIGINT`/`SIGTERM`, prove repeated signals share one shutdown,
  exercise the 30-second forced exit, verify failure exit status, or observe
  Pino flush completion.
- **Impact:** The component-level ordering is supported by tests, but the
  process boundary that enforces exit behavior is verified only by code
  inspection and build/typecheck. Signal timing and timer behavior therefore
  remain an operational uncertainty.
- **Recommendation:** Add a bounded subprocess test (using a test-only
  application configuration) for successful signal shutdown and a controlled
  timeout/failure path. Avoid tests that wait the full 30 seconds; make the
  deadline injectable or exercise a bounded lower-level seam without changing
  production defaults.
- **Upcoming-phase mapping:** R7's verification section explicitly requires
  successful exit and forced-exit behavior. This remains open until those
  process-level expectations are exercised; the current integration tests do
  not fully satisfy that verification item.

### Cross-feature and scope notes

- `listFailedJobs()` and `requeue()` are backend queue/service methods only;
  this commit adds no authenticated HTTP route, dashboard screen, or CLI.
  The future admin-panel plan now describes retrying only
  `failed_permanent` jobs, but that planned UI is not implemented here.
- Requeueing a permanently failed job is not a resolution path for an
  `uncertain` send. The existing R6-C gap—an operator workflow to verify and
  resolve uncertain outcomes—remains separate and is not closed by this
  dead-letter work.
- The R7 plan contains additional unfinished tasks (including broader
  `console.*` replacement, reconnect bounds, empty-caption handling, shared
  `LANGUAGE_ORDER`, response-contract consolidation, and recovery tests).
  Completing these three foundations does not mean R7 or combined R7/R8 is
  complete.

### Recommendation

Proceed with the remaining R7 scope, keeping PRF-A and PRF-C visible in its
acceptance evidence. Resolve PRF-B before exposing historical event details
through the admin audit browser. Preserve the accepted R6-D/R6-E tradeoffs as
operational assumptions until their limits are verified or revisited.

## Phase R7 — Final Polish

**Review date:** 2026-11-28
**Commit under review:** R7 implementation commit `85cbf29`; follow-up fixes are committed with this revision
**Scope:** Structured logging, event-detail filtering, shutdown, delivery
edge cases, reconnect bounds, AI response contracts, language ordering,
dead-letter behavior, recovery tests, and directly related documentation.
**Review type:** Same-session implementation audit; not an independent QA sign-off.

### Overall assessment

The implementation addresses the main R7 objectives without changing the
message-routing contract or the at-most-once policy for uncertain sends.
Structured Pino logging is wired through the default application composition,
the event repository now uses finite state vocabularies and constrained
identifier/error-code formats, empty captions are omitted, and reconnects are
bounded. The existing failed-job migration/list/requeue path remains
transactional and preserves attempt history; it was verified rather than
duplicated. `LANGUAGE_ORDER` is defined once in `src/config/languages.ts` and
used by the router and announcement pipeline. The implementation uses the
pipeline, rather than `message-ingestor.ts`, for language response ordering;
that is the layer where translations are constructed and has no observable
contract impact.

Audit verification reran `npm test` (14 files, 130 tests), `npm run typecheck`,
and `npm run build`; all passed. `rg "console\." src` returned no matches.
These checks do not prove live WhatsApp replay, provider behavior, or
production-data safety.

### Finding R7-A — Unexpected AI errors can be held without a diagnostic

- **Severity:** Medium (operational visibility; no data-loss or broadcast
  defect reproduced)
- **Finding:** `AnnouncementPipeline.process()` catches exceptions from
  `AiProcessor.process()` and marks the announcement
  `held_validation_failed`, but the caught `error` is not logged or otherwise
  classified (`src/ingestion/announcement-pipeline.ts:227`). Common provider
  and response-contract failures are logged inside `AiProcessor`, but not
  every exception is covered there. For example, an exception while recording
  the `AI_IGNORED` event after a successful model response can escape the
  processor without an AI failure log and then be converted to a held result
  by this catch.
- **Impact:** A technical persistence/processing failure can appear as an
  ordinary validation hold, while the FIFO worker continues. This hides the
  cause from operators and makes recovery triage harder. The provider-failure
  logger also omits the already-available `tracer.traceId`
  (`src/ai/ai-processor.ts:402`); the ingestion backpressure warning similarly
  omits the tracer ID created just before it (`src/ingestion/message-ingestor.ts:107`).
- **Recommendation:** Log a safe error code and trace ID at the owning
  application boundary for exceptions not already logged, and avoid duplicate
  reporting for errors deliberately logged inside `AiProcessor`. Add a focused
  test for an unexpected post-generation persistence error and assert that it
  remains held while producing a safe, correlated diagnostic. Do not log raw
  provider messages or validation text.
- **Upcoming-phase mapping:** The R7 logging objective covers these paths; no
  later phase in the current remediation plan is defined to fix them
  automatically. Resolve this as an R7 follow-up before relying on the new
  logging as the operational failure record.
- **Resolution:** Thrown AI-processing errors are now logged once at the
  application boundary with a safe error code, announcement ID, and trace ID;
  internal provider-failure handling no longer emits a duplicate diagnostic.
  Interrupted recovery uses the same boundary, and queue-backpressure warnings
  include the trace ID. A regression test forces an `AI_IGNORED` event-write
  failure and verifies the announcement remains held, creates no jobs, and
  emits one correlated log without the error message.

### Finding R7-B — Interrupted image-caption recovery does not check media availability

- **Severity:** Medium (restart recovery reliability; conditional on missing
  or unreadable local media)
- **Finding:** `recoverInterrupted()` explicitly checks media availability
  for `IMAGE_ONLY` records, but the `IMAGE_CAPTION` path continues through AI
  recovery and queues delivery jobs using `source.mediaLocalPath` without
  checking that the image still exists
  (`src/ingestion/announcement-pipeline.ts:75-103, 107-180`). The dispatcher
  later requires both media path and MIME type and reads the file
  (`src/delivery/dispatcher.ts:205-216`). A missing path can therefore
  produce queued jobs that fail permanently during dispatch instead of a
  recoverable hold; the current recovery tests cover text and `IMAGE_ONLY`,
  but not `IMAGE_CAPTION` (`tests/unit/phase3-ingestion.test.ts:561, 609`).
- **Impact:** A process restart can turn an interrupted image-caption
  announcement with unavailable media into four terminal delivery failures.
  This does not create an accidental text-only broadcast, but it loses the
  intended image delivery and misclassifies a media-integrity problem as
  delivery failure.
- **Recommendation:** Check the persisted media path before requeueing
  interrupted `IMAGE_CAPTION` work, hold it with a safe diagnostic if missing,
  and add success/missing-media recovery tests. Keep the existing
  `IMAGE_ONLY` behavior consistent.
- **Upcoming-phase mapping:** The R7 plan requires representative interrupted
  recovery coverage, but the current R7 tests do not exercise this image
  subtype. No defined later remediation phase automatically closes this gap;
  include it before claiming media recovery coverage is complete.
- **Resolution:** Recovery now preflights persisted media for both
  `IMAGE_ONLY` and `IMAGE_CAPTION` before resuming work. Missing media is held
  with `MEDIA_FILE_UNAVAILABLE` and produces no delivery jobs; valid caption
  media resumes translation and delivery. A safe MIME fallback is persisted
  to delivery jobs when older caption records lack MIME metadata. The
  follow-up re-audit finds a remaining readability limitation; see the
  re-audit section below.

### Finding R7-C — Bootstrap logger uses an unvalidated environment level

- **Severity:** Low (invalid-configuration diagnostics only)
- **Finding:** `bootstrapLogger` is constructed at module import with the raw
  `process.env.LOG_LEVEL` (`src/observability/logger.ts:7`), while accepted
  values are validated later by `parseEnv()` (`src/config/env.ts:15, 50`).
  Pino throws during construction for an invalid level, so a typo such as
  `LOG_LEVEL=invalid-level` fails while importing `app.ts`, before `main()`'s
  startup catch can log the normal `Application startup failed` message.
- **Impact:** The service still fails fast, as it should for invalid
  configuration, but bypasses the repository's validated configuration error
  path and may emit a less useful module-initialization exception.
- **Recommendation:** Keep the bootstrap logger at a fixed valid level or
  construct it only after successful configuration parsing; preserve a safe
  logger for reporting parse failures.
- **Upcoming-phase mapping:** This is not addressed by the R7 acceptance
  checklist and is not automatically covered by an upcoming phase. It is a
  small diagnostic-hardening follow-up, not a blocker for normal valid
  configuration.
- **Resolution:** The bootstrap logger now uses fixed `info` level until
  environment configuration has been validated. A module-isolated test
  confirms importing it succeeds with an invalid `LOG_LEVEL` and retains the
  valid bootstrap level.

### R7 closure of pre-R7 findings and cross-feature notes

- **PRF-A — Event-detail strings:** Addressed for current use. The R7
  repository boundary now restricts state/decision values to finite sets,
  narrows identifier/error-code formats, and tests phone-like and URL-like
  values under approved keys. This is a material privacy improvement, not a
  guarantee that historical rows were cleaned.
- **PRF-B — Historical event rows:** Still open before enabling an
  operator-facing audit-log browser. New-write filtering does not rewrite
  prior `details_json`.
- **PRF-C — Shutdown control verification:** The injected timer/exit seam now
  tests shared shutdown calls, flush-before-success, failure/forced exits,
  and no later success exit after the deadline. End-to-end tests also verify
  active send/ingestion draining and that SQLite remains open when dispatch
  cannot drain. No subprocess sends actual OS signals, so signal registration
  and real process termination remain an integration-confidence limit rather
  than an untested shutdown-control implementation.
- The backend dead-letter methods still have no authenticated operator API,
  dashboard, or CLI. This remains a future admin-surface decision and does
  not make `uncertain` jobs requeueable.
- The accepted R6 memory/replay assumptions remain operational assumptions;
  R7 does not make the waiting ingestion queue durable or verify Baileys
  replay in a live deployment.

### Recommendation

The follow-up fixes close R7-A and R7-C and address missing media for R7-B;
they do not yet prove that a present media file is readable. Resolve or
explicitly accept that residual before treating R7-B as fully closed.
Independent QA remains pending. Preserve PRF-B as a pre-exposure requirement
for any event-log browser; the other R6 operational assumptions remain
explicitly accepted rather than solved by this phase.

## R7 Follow-up Re-Audit

**Review date:** 2026-11-28
**Scope:** Re-check the fixes for R7-A through R7-C against the
R7 logging, AI, recovery, delivery, and startup contracts, including their
effects on adjacent services.
**Review type:** Same-session implementation re-audit; not independent QA.

### Results

- **R7-A — AI diagnostics:** The default ingestion and interrupted-recovery
  paths now catch thrown `AiProcessor` errors at the pipeline boundary, log
  one safe diagnostic containing `traceId`, `announcementId`, and a bounded
  `errorCode`, then preserve the held outcome. Removing the processor's
  duplicate thrown-error log is consistent with the current call graph:
  `AnnouncementPipeline` is the production caller. The event-write failure
  regression test verifies the held state, no jobs, and a single message-free
  log. One observability detail was lost in the move: provider HTTP status is
  still persisted in `AI_PROCESS_FAILED` event details, but no longer appears
  in the Pino error record, which contains only the error name/code. If
  external Pino logs are the primary operator surface, consider retaining the
  numeric status there as well; otherwise it requires querying event logs.
- **R7-B — Image-caption recovery:** Missing, empty, or non-regular media is
  held before AI recovery and queue persistence; the test verifies no jobs are
  created for missing caption media. Valid caption recovery queues all four
  jobs, and the MIME fallback is present on those jobs, which is the metadata
  consumed by `DeliveryDispatcher`. The interrupted announcement row itself
  can retain a null MIME value when it already existed, but dispatch uses the
  job's fallback value, so this is not a delivery defect.
- **R7-C — Bootstrap logger:** The logger remains valid at import time, while
  the configured logger is still created from validated environment values.
  An additional `npm run dev` smoke test with `LOG_LEVEL=invalid-level`
  reached the normal `Application startup failed` fatal log and exited with
  code 1. The catch currently reports only `errorCode: "Error"`, so this
  confirms the startup path but does not identify the invalid field; any
  richer diagnostic should avoid logging arbitrary environment values.

### Residual R7-B finding — Media readability is not preflighted

- **Severity:** Medium, conditional on filesystem permissions or corruption.
- **Evidence:** `isAvailableMediaFile()` uses `stat()` and checks only regular
  file type and nonzero size. It does not open the file for reading. On a
  POSIX deployment, a file can pass `stat()` while lacking read permission.
  Recovery can then queue the jobs, and the dispatcher's later `readFile()`
  failure is classified by `RetryPolicy` as `failed_permanent` rather than
  held as a media-integrity issue.
- **Impact:** This leaves a narrower version of the original media-recovery
  risk for both image kinds. It does not invalidate the missing-file fix or
  change the routing contract, but an inaccessible image may still become
  four terminal delivery failures.
- **Recommendation:** Before marking R7-B fully closed, decide whether to
  preflight actual read access (for example, open and close the regular file)
  or explicitly accept permission-related failures as an operational risk.
  Keep the existing `R6-H` limitation visible: filesystem errors other than
  `ENOENT` currently propagate from recovery and can fail application startup.

### Verification

- **Passed:** `npm test` — 15 files, 132 tests.
- **Passed:** `npm run typecheck` and `npm run build`.
- **Passed:** Invalid-`LOG_LEVEL` startup smoke test — fatal startup message,
  exit code 1.
- **Passed:** `rg "console\." src` returned no matches; `git diff --check`.
- **Limitations:** No live WhatsApp/provider test or POSIX permission test was
  run in this Windows environment. The follow-up changes are committed;
  independent QA is pending.
