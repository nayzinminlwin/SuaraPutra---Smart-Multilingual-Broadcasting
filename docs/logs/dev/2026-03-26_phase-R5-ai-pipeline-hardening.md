# Development Log: Phase R5 — AI Pipeline Hardening

**Date and time:** 2026-03-26 15:48
**Agent:** Backend developer
**Moderator:** Not specified
**Status:** Complete — implementation, verification, documentation, and phase commit complete

## 1. Objective

Harden AI provider contracts, retries, prompt boundaries, URL validation,
request throttling, and token-usage observability as authorized by Phase R5.

## 2. Scope and Acceptance Criteria

**Authorized phase:** R5 — AI pipeline hardening
**Acceptance criteria:**

- Derive Gemini's JSON Schema from the sole Zod response schema and validate
  provider JSON at the provider boundary.
- Configure bounded transient retries and validation regeneration retries.
- Separate fixed system instructions from JSON-encoded, escaped user context.
- Normalize source text before URL validation.
- Log per-request Gemini token metadata and persist daily cumulative totals.
- Apply the configurable 10-RPM default limiter to every provider request,
  including normal ingestion and interrupted-work recovery.

**Explicitly out of scope:**

- Live Gemini or WhatsApp calls.
- Optional daily token-budget enforcement.
- Major-version Zod migration.

## 3. References

- [Remediation plan, Phase R5](../../audits/remediation-plan.md)
- [Architecture, AI processing pipeline](../../architecture.md)
- [Project plan, Phase 4 AI pipeline](../../project-plan.md)
- [AI translation engine skill](../../../.github/skills/ai-translation-engine/SKILL.md)

## 4. Changes Made

**Files created:**

- `src/ai/rate-limiter.ts`
- `tests/unit/remediation-r5.test.ts`
- `docs/logs/dev/2026-03-26_phase-R5-ai-pipeline-hardening.md`

**Files modified:**

- `src/ai/ai-processor.ts`, `src/ai/model-provider.ts`,
  `src/ai/prompts/translation.prompt.ts`
- `src/app.ts`, `src/config/env.ts`, `src/database/repositories/event-log.repo.ts`,
  `src/validation/translation-validator.ts`
- `package.json`, `package-lock.json`
- `tests/integration/e2e-pipeline.test.ts`,
  `tests/unit/phase0-init.test.ts`,
  `tests/unit/phase3-ingestion.test.ts`,
  `tests/unit/phase4-ai-and-validation.test.ts`,
  `tests/unit/remediation-r1.test.ts`,
  `tests/unit/remediation-r2.test.ts`,
  `tests/unit/remediation-r3.test.ts`
- `docs/architecture.md`, `docs/DECISIONS.md`, `docs/project-plan.md`,
  `.github/skills/ai-translation-engine/SKILL.md`,
  `docs/audits/remediation-phase-audits.md`

**Files deleted:** None.

**Implementation summary:**

- Gemini schema is generated from Zod using OpenAPI 3 output (including
  nullable language fields). Provider JSON is parsed and Zod-validated before
  returning a typed response plus separate usage metadata.
- Transient retry defaults are 3 attempts, 1,000 ms exponential base, a
  30,000 ms exponential cap, and up to 250 ms jitter. Validation defaults to
  two regeneration retries.
- System instructions are sent separately. User content and context are
  JSON-encoded in `<user_context>` and `<` is escaped before delimiting.
- AI calls normalize source text before URL extraction. URL validation errors
  no longer echo the source URL into logs.
- Gemini token counts are emitted through the structured logger and stored in
  `AI_TOKEN_USAGE` events with UTC daily cumulative totals. Mock provider calls
  do not generate fake usage records.
- A serialized, in-memory token bucket applies the configured rate to every
  provider attempt. Normal ingestion and recovery share the same
  `AiProcessor.process()` path.

## 5. Technical Decisions and Deviations

- **Decision:** Use an in-memory token bucket with burst capacity equal to the
  configured requests-per-minute rate.
  **Rationale:** R5 requests a simple token-bucket or sliding-window limiter;
  the deployment architecture is single-instance. Each request after the
  initial burst waits for token refill.
- **Decision:** Reuse `event_logs.details_json` for request usage and daily
  cumulative totals; no schema migration was needed.
  **Rationale:** The existing event table already persists operational usage
  records, and each event stores both the request data and running UTC-day
  totals.
- **Deviation:** `zod-to-json-schema` is deprecated upstream (its README says
  active maintenance ended in November 2025). It remains in use because the
  approved R5 plan explicitly requires it; moving to Zod 4's native generator
  would be a major dependency migration.

## 6. Deliverables

| Deliverable | Status | Description |
|---|---|---|
| Single Zod schema and typed provider result | Complete | Derived OpenAPI 3 JSON Schema; provider parses and validates JSON |
| Retry and validation-retry policy | Complete | Configurable exponential backoff with jitter; two validation retries by default |
| Prompt and URL hardening | Complete | Separate system instruction, escaped `<user_context>`, normalized source comparison |
| Token usage and rate limiting | Complete | Per-request and daily event records; 10-RPM default tested in ingestion and recovery |
| Independent QA | Pending | Tester-owned independent QA has not been performed |

## 7. Verification

**Commands run:**

```text
npm test -- tests/unit/remediation-r5.test.ts tests/unit/phase4-ai-and-validation.test.ts tests/unit/phase0-init.test.ts
npm test -- tests/unit/phase3-ingestion.test.ts tests/unit/remediation-r5.test.ts
npm test
npm run typecheck
npm run build
npm audit --omit=dev --json
```

**Results:**

- **Passed:** Final full suite: 13 test files, 114 tests. Focused R5 suite:
  9 tests. Recovery and R5 suites: 23 tests. Typecheck and production build
  passed.
- **Failed and corrected:** An intermediate full-suite run exposed that the
  E2E test expected the safe provider failure event to retain HTTP status.
  Numeric status was added while raw provider error text remains excluded;
  the final full suite passed.
- **Security audit:** `npm audit --omit=dev --json` reports a high-severity
  advisory for the existing Zod 3 dependency. The fix reported by npm is
  Zod 4.6.7, a major-version upgrade; it was not made in this phase.
- **Skipped:** No live Gemini, WhatsApp, or production-data tests. `npm run
  lint` was not run separately because it invokes the same TypeScript command
  as `npm run typecheck`.

## 8. Risks, Known Issues, and Follow-up

- `zod-to-json-schema` is no longer actively maintained. Review a separately
  authorized Zod 4 migration, which can also address the existing Zod advisory.
- The in-memory limiter resets on process restart and is per `AiProcessor`
  instance; it is not a distributed/global quota.
- Daily usage is retained according to event-log retention
  (`DATA_RETENTION_DAYS`, currently 14). No monthly cost aggregation or
  optional daily budget guard was added.
- **Tester focus:** Verify R5 behavior independently, especially Gemini schema
  acceptance, prompt-injection fixtures, retry boundaries, UTC usage totals,
  and burst limiting through both ingestion and recovery.

## 9. Commit and Documentation

**Commit:** `fb27e7b` — `feat(ai): harden translation pipeline`
**Related documentation:** [Architecture](../../architecture.md),
[project plan](../../project-plan.md),
[R1–R8 phase audits](../../audits/remediation-phase-audits.md)

## 10. Post-R5 Security Follow-up — Zod 4

**Date:** 2026-12-01
**Status:** Implemented and locally verified; no live Gemini request performed

The user authorized the previously deferred major-version security update.
Zod was upgraded to `4.6.7`, and the deprecated `zod-to-json-schema`
dependency was removed in favor of native `z.toJSONSchema()` generation.
The generator targets OpenAPI 3.0 to preserve the existing Gemini-facing
nullable-field contract. Zod 4's transformed environment-schema default also
now uses the boolean output value (`false`) rather than the string input value.

**Files changed:** `package.json`, `package-lock.json`,
`src/ai/model-provider.ts`, `src/config/env.ts`, and the remediation
plan/audit records. The existing schema regression test passed unchanged.

**Verification:**

- **Passed:** Focused schema/config tests — 3 files, 17 tests.
- **Passed:** Full suite — 15 files, 139 tests; typecheck; production build.
- **Passed:** `npm audit --omit=dev --json` — zero production vulnerabilities.
- **Failed as expected:** Full `npm audit --json` remains nonzero for
  development-only Vitest dependency advisories; those upgrades are outside
  this change.
- **Not run:** Live Gemini structured-output request; the unit test verifies
  the generated schema shape but not remote provider acceptance.

**Commit:** To be recorded in the completion report.
**Related audit:** [Remediation phase audits](../../audits/remediation-phase-audits.md)
