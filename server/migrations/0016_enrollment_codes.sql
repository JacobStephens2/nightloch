ALTER TABLE macs ADD COLUMN name TEXT;
ALTER TABLE macs ADD COLUMN added_at INTEGER;
ALTER TABLE macs ADD COLUMN first_reported_at INTEGER;

-- Older Macs have no enrollment timestamp. Preserve the earliest recorded evidence
-- still available, using the end of the hour as the bound for rolled-up Coverage.
UPDATE macs SET first_reported_at = (
  SELECT MIN(recorded_at) FROM (
    SELECT (SELECT received_at FROM heartbeats WHERE mac_id = macs.id AND account_id = macs.account_id
            ORDER BY received_at, id LIMIT 1) AS recorded_at
    UNION ALL
    SELECT (SELECT hour_start + 3599 FROM coverage_rollups WHERE mac_id = macs.id AND account_id = macs.account_id
            ORDER BY hour_start LIMIT 1)
  )
);
CREATE INDEX idx_macs_without_dates ON macs (id) WHERE added_at IS NULL AND first_reported_at IS NULL;

CREATE TABLE enrollment_codes (
  code_hash TEXT PRIMARY KEY NOT NULL,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  claim_id TEXT,
  claimed_at INTEGER
);
CREATE INDEX idx_enrollment_codes_expiry ON enrollment_codes (expires_at);
