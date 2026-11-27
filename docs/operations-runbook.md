# SuaraPutra: Operations Runbook

> **Status:** Phase 6 baseline
> **References:** [`docs/project-plan.md`](./project-plan.md) and [`docs/architecture.md`](./architecture.md)

## 1. Runtime and deployment

The service runs from `/opt/suaraputra` under `suaraputra.service`. Keep
`private/whatsapp-auth` mode `700`, keep `.env` outside Git, and use the
configured `NODE_OPTIONS=--max-old-space-size=512` and `MemoryMax=800M`
guardrails. The provisioning script creates the 2 GB swap file and caps
journald at 200 MB.

## 2. WhatsApp authentication and group verification

Set `WHATSAPP_ADAPTER_MODE=baileys`, start the service interactively for the
first pairing, and complete QR/pairing with the dedicated account. The adapter
stores multi-file credentials in `WHATSAPP_AUTH_DIR`; never copy those files
into logs or Git. Before enabling publishing, inspect every configured group
with `getGroupMetadata` and verify `botIsParticipant`, `botCanSend`, the
Community parent, and the trusted JID mapping. Baileys v7 matches both the
phone-number JID and LID, including alternate sender identities. For
`announce: true` groups, confirm that the matched bot participant is an admin
or superadmin before enabling publishing.

The adapter records `acknowledgedAtIso` when `sendMessage()` resolves. This is
provider request acceptance, not a client-emitted delivery ACK.

Transient disconnects reconnect with bounded backoff. A `loggedOut` disconnect
halts reconnection and requires operator re-pairing.

## 3. Kill switch, recovery, and retention

Set `BROADCAST_KILL_SWITCH=true` and restart the service to stop new delivery
claims without deleting durable queue state. `uncertain` jobs must be checked
against WhatsApp delivery evidence before any manual reconciliation; they are
never automatically resent. On startup and every recovery interval, expired
`sending` leases become `uncertain`.

The health snapshot exposes safe connection and queue-state counts. Retention
does not run during startup; it runs on the scheduled daily cycle. It removes
old event logs and old `completed` / `ignored` announcements, cascading their
translations and delivery history. Active, held, and `partial_failure`
announcements are retained. Old media is removed only after no retained source,
announcement, or delivery job refers to it.

Before applying pending SQL migrations, the migrator creates a consistent SQLite
snapshot beside the database as
`<database filename>.backup-<timestamp>.sqlite` and logs its path. Keep these
backups out of Git and monitor their disk usage. To restore, stop the service,
preserve the current database for investigation, verify the selected backup,
then restore it using the approved deployment procedure. Database backups do
not include WhatsApp authentication state.

## 4. Google Cloud checks

On `suaraputra-server`, verify Ubuntu 24.04 x86_64, Node.js 22, SQLite,
`/swapfile`, journald limits, the systemd unit, and writable `data/media`.
The live SIM smoke test remains postponed until the physical redONE SIM is
available; synthetic E2E coverage is the release evidence available before
that event.
