-- Keep the Phone label with the change so a Phone Departure preserves its history.
-- An Account Departure deletes the history with the Account.
CREATE TABLE app_changes (
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  phone_id TEXT NOT NULL,
  phone_name TEXT NOT NULL,
  change_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('install', 'remove')),
  package_name TEXT NOT NULL,
  display_name TEXT,
  opens_web_links INTEGER CHECK (opens_web_links IN (0, 1)),
  install_source TEXT,
  signing_certificate_fingerprint TEXT,
  seen_at_ms INTEGER NOT NULL,
  time_exact INTEGER NOT NULL CHECK (time_exact IN (0, 1)),
  reported_late INTEGER NOT NULL CHECK (reported_late IN (0, 1)),
  PRIMARY KEY (phone_id, change_id)
);

CREATE INDEX idx_app_changes_account_seen ON app_changes (account_id, seen_at_ms DESC, phone_id, change_id);
CREATE INDEX idx_app_changes_seen ON app_changes (seen_at_ms);
