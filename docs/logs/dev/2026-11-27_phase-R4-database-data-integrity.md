# Development Log: Phase R4 — Database & Data Integrity

**Date and time:** 2026-11-27 15:06 +08:00
**Agent:** AI assistant using Copilot SDK in VS Code
**Moderator:** Not specified
**Status:** Completed

## 1. Objective

Address R4 database safety and efficiency findings: create an additive query
index, bound retention of old records without deleting active work, reduce
repository reads, use `RETURNING` on hot inserts, back up before pending
migrations, and avoid statement Proxy instrumentation outside debug logging.

## 2. Scope and Acceptance Criteria

**Authorized phase:** R4 — Database & Data Integrity
**Acceptance criteria:**

- Add the poll-query index and document, but retain, `group_config`.
- Run event-log, terminal-announcement, and eligible source retention only on
  the scheduled cycle; preserve active/held/partial-failure work and referenced
  media.
- Use explicit query projections and `INSERT ... RETURNING` where applicable.
- Create and log a consistent database snapshot before pending migrations.
- Instrument statements only when debug logging is enabled.
- Verify migration, retention, query plan, auth-path exclusion, tests, typecheck,
  and production build.

**Explicitly out of scope:**

- Modifying or reading production databases, live WhatsApp state, or
  `private/whatsapp-auth`.
- Dropping `group_config`, automatic backup rotation, and inventing an
  announcement status not present in the schema.

## 3. References

- [Remediation plan](../../audits/remediation-plan.md), Phase R4
- [Database audit](../../audits/02-database.md)
- [Operations runbook](../../operations-runbook.md)
- [Development log template](../../templates/dev_log_template.md)

## 4. Changes Made

**Files created:**

- `src/database/migrations/003_remediation.sql`
- `tests/unit/remediation-r4.test.ts`
- `docs/logs/dev/2026-11-27_phase-R4-database-data-integrity.md`

**Files modified:**

- `docs/operations-runbook.md`
- `src/app.ts`
- `src/database/client.ts`
- `src/database/migrator.ts`
- `src/database/repositories/announcement.repo.ts`
- `src/database/repositories/delivery-attempt.repo.ts`
- `src/database/repositories/delivery-job.repo.ts`
- `src/database/repositories/source-message.repo.ts`
- `src/database/repositories/translation.repo.ts`
- `src/ingestion/context-assembler.ts`
- `src/observability/health.ts`
- `tests/integration/e2e-pipeline.test.ts`
- `tests/unit/phase1-database.test.ts`
- `tests/unit/phase3-ingestion.test.ts`
- `tests/unit/remediation-r1.test.ts`

**Files deleted:** None

**Implementation summary:**

- Added the requested additive delivery polling index and a SQL comment
  preserving `group_config`.
- Retention now prunes old event logs and old `completed`/`ignored`
  announcements transactionally, with cascading history deletion. It protects
  processing, queued, held, and `partial_failure` announcements, prunes only
  eligible source rows, and deletes aged media only when no retained database
  row references it.
- Removed the startup retention invocation; the existing daily timer is the
  only automatic retention trigger.
- Replaced repository wildcard reads with explicit projections, used
  `RETURNING` for announcement, source-message, and delivery-job inserts, and
  reduced context-window rows to the fields the assembler consumes. The
  delivery claim query reads only the candidate ID before retrieving the full
  row after claiming it.
- The migrator snapshots the SQLite database with `VACUUM INTO` before applying
  pending migrations, logs the backup path, and aborts if the snapshot fails.
- Statement Proxies are created only when the configured logger enables debug.
- Updated the operations runbook with retention and backup/restore guidance.

## 5. Technical Decisions and Deviations

- **Decision:** Use SQLite `VACUUM INTO` rather than copying the live database
  file.
  **Rationale:** It creates a consistent SQLite snapshot, including committed
  state, without changing the synchronous migration API.
- **Decision:** Retain `partial_failure` announcements and skip a nonexistent
  `failed` status.
  **Rationale:** The schema does not define `failed`, and the plan explicitly
  protects `partial_failure`; inventing a status or deleting that work would
  risk delivery history.
- **Decision:** Skip the pre-migration snapshot for in-memory databases and
  emit a warning.
  **Rationale:** They have no filesystem database path to back up.
- **Deviation:** The backup mechanism is a logical SQLite snapshot rather than
  a filesystem copy.
  **Rationale:** It satisfies the consistent pre-migration backup requirement
  while the database may be active.

## 6. Deliverables

| Deliverable | Status | Description |
|---|---|---|
| Additive migration and index | Complete | Index exists after migration; query-plan test confirms it is used. |
| Scheduled retention | Complete | Tests cover 1,000 old event rows, terminal pruning/cascades, active-state protection, and referenced-media protection. |
| Explicit repository projections | Complete | Repository search found no wildcard reads. |
| `RETURNING` inserts | Complete | Applied to announcement, source-message, and delivery-job inserts. |
| Pre-migration snapshot | Complete | Synthetic database test verifies retained data and absence of pending schema changes in the backup. |
| Debug-only statement Proxy | Complete | Focused test verifies info-level statements are raw and debug-level statements are proxied. |
| Auth-path exclusion | Complete | Search of `src/database` found no `whatsapp-auth` references. |
| Operations guidance | Complete | Runbook documents scheduled retention and backup handling. |

## 7. Verification

**Commands run:**

```text
npm test -- tests/unit/remediation-r4.test.ts tests/unit/phase1-database.test.ts tests/integration/e2e-pipeline.test.ts --reporter=json --outputFile=<temporary report> --silent
npm test -- --reporter=json --outputFile=<temporary report> --silent
npm run typecheck
npm run build
git diff --check
rg -n "SELECT \*|SELECT [A-Za-z_]+\.\*" src\database\repositories
rg -n "whatsapp-auth" src\database
```

**Results:**

- **Passed:** Focused R4, database, and end-to-end tests — 3 files, 18 tests.
- **Passed:** Full test suite — 12 files, 104 tests.
- **Passed:** Typecheck and production build.
- **Passed:** `git diff --check`.
- **Passed:** Repository wildcard-read search and database auth-path search both
  returned no matches.
- **Failed:** None.
- **Skipped / blocked:** No production database, WhatsApp account, or
  authentication data was accessed.

## 8. Risks, Known Issues, and Follow-up

- Backups are retained beside the database; no automatic rotation policy was
  specified. Operations should monitor disk usage and apply the approved
  deployment restore procedure if needed.
- The migration runner intentionally warns and skips snapshot creation for
  in-memory databases.
- **Tester focus:** Independently verify migration failure when backup creation
  is unavailable, daily-only retention scheduling, cascade behavior on a
  disposable database, and index use with representative production-scale
  query plans.

## 9. Commit and Documentation

**Commit:** To be recorded in the phase completion report.
**Related documentation:** [Remediation plan](../../audits/remediation-plan.md);
[operations runbook](../../operations-runbook.md)
