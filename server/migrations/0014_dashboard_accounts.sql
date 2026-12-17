-- The Mac migration already scopes Partner addresses to their Account and
-- preserves each Mac's history under its registered ID.
CREATE INDEX partners_active_login_email ON partners (email COLLATE NOCASE) WHERE active = 1;
CREATE INDEX partners_active_legacy_email ON partners ((email GLOB '*[^!-~]*')) WHERE active = 1;

ALTER TABLE mac_gap_state ADD COLUMN email_retry_at INTEGER;

CREATE TABLE config_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  email_retry_at INTEGER NOT NULL
);
CREATE INDEX config_alerts_account_order ON config_alerts (account_id, id);

CREATE INDEX episodes_account_ended ON episodes (account_id, ended_at, last_seen_at);
DROP INDEX invitations_email;
CREATE INDEX invitations_account_email ON invitations (account_id, email);
