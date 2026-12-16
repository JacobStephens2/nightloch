ALTER TABLE macs ADD COLUMN name TEXT;
ALTER TABLE macs ADD COLUMN added_at INTEGER;

CREATE TABLE enrollment_codes (
  code_hash TEXT PRIMARY KEY NOT NULL,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  claim_id TEXT,
  claim_expires_at INTEGER
);
CREATE INDEX idx_enrollment_codes_expiry ON enrollment_codes (expires_at);
