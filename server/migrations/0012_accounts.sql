-- Accounts (ADR 0006). Each Monitored User has one; everything that belongs to them carries its id.
-- The single-user server becomes Account #1: existing rows take the default.
-- Its Monitored User address is filled from the MONITORED_USER_EMAIL secret on first use,
-- so the real address never appears in this public repo.
CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  monitored_user_email TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
INSERT INTO accounts (id, monitored_user_email, created_at) VALUES (1, '', unixepoch());

ALTER TABLE partners ADD COLUMN account_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE invitations ADD COLUMN account_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE heartbeats ADD COLUMN account_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE episodes ADD COLUMN account_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE gap_state ADD COLUMN account_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE monitor_states ADD COLUMN account_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE power_notices ADD COLUMN account_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE uninstall_state ADD COLUMN account_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE offline_periods ADD COLUMN account_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE coverage_rollups ADD COLUMN account_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE config_baseline ADD COLUMN account_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE report_state ADD COLUMN account_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE login_tokens ADD COLUMN account_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE sessions ADD COLUMN account_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE sent_emails ADD COLUMN account_id INTEGER NOT NULL DEFAULT 1;
