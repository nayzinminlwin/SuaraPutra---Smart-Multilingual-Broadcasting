-- NOTE: group_config is currently unused (groups are configured via environment variables).
-- Retained for potential future use; discuss with the developer before removal.

CREATE INDEX IF NOT EXISTS idx_delivery_jobs_group_status
  ON delivery_jobs (
    target_group_jid,
    status,
    source_timestamp_ms,
    announcement_seq,
    language_order
  );
