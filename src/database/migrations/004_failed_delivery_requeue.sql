ALTER TABLE delivery_jobs
  ADD COLUMN failed_permanently_at TEXT;

UPDATE delivery_jobs
SET failed_permanently_at = updated_at
WHERE status = 'failed_permanent';

CREATE INDEX IF NOT EXISTS idx_delivery_jobs_failed_permanent
  ON delivery_jobs (failed_permanently_at DESC, source_timestamp_ms ASC, announcement_seq ASC)
  WHERE status = 'failed_permanent';
