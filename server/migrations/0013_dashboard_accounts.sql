-- A person can be a Partner of more than one Account, and Macs can share names.
-- Copy existing rows with their Account IDs and keep the original defaults for Account #1.
CREATE TABLE partners_by_account (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  is_primary INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  account_id INTEGER NOT NULL DEFAULT 1,
  UNIQUE (account_id, email)
);
INSERT INTO partners_by_account (id, name, email, is_primary, active, account_id)
  SELECT id, name, email, is_primary, active, account_id FROM partners;
DROP TABLE partners;
ALTER TABLE partners_by_account RENAME TO partners;
CREATE INDEX partners_active_login_email ON partners (email COLLATE NOCASE) WHERE active = 1;
CREATE INDEX partners_active_legacy_email ON partners ((email GLOB '*[^!-~]*')) WHERE active = 1;

CREATE TABLE gap_state_by_account (
  mac_name TEXT NOT NULL,
  alert_sent_at INTEGER,
  gap_started_at INTEGER,
  email_retry_at INTEGER,
  account_id INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (account_id, mac_name)
);
INSERT INTO gap_state_by_account (mac_name, alert_sent_at, gap_started_at, account_id)
  SELECT mac_name, alert_sent_at, gap_started_at, account_id FROM gap_state;
DROP TABLE gap_state;
ALTER TABLE gap_state_by_account RENAME TO gap_state;

CREATE TABLE monitor_states_by_account (
  mac_name TEXT NOT NULL,
  monitor_key TEXT NOT NULL,
  is_healthy INTEGER NOT NULL,
  changed_at INTEGER NOT NULL,
  account_id INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (account_id, mac_name, monitor_key)
);
INSERT INTO monitor_states_by_account (mac_name, monitor_key, is_healthy, changed_at, account_id)
  SELECT mac_name, monitor_key, is_healthy, changed_at, account_id FROM monitor_states;
DROP TABLE monitor_states;
ALTER TABLE monitor_states_by_account RENAME TO monitor_states;

CREATE TABLE power_notices_by_account (
  mac_name TEXT NOT NULL,
  kind TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  account_id INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (account_id, mac_name)
);
INSERT INTO power_notices_by_account (mac_name, kind, received_at, account_id)
  SELECT mac_name, kind, received_at, account_id FROM power_notices;
DROP TABLE power_notices;
ALTER TABLE power_notices_by_account RENAME TO power_notices;

CREATE TABLE uninstall_state_by_account (
  mac_name TEXT NOT NULL,
  uninstalled_at INTEGER NOT NULL,
  account_id INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (account_id, mac_name)
);
INSERT INTO uninstall_state_by_account (mac_name, uninstalled_at, account_id)
  SELECT mac_name, uninstalled_at, account_id FROM uninstall_state;
DROP TABLE uninstall_state;
ALTER TABLE uninstall_state_by_account RENAME TO uninstall_state;

CREATE TABLE offline_periods_by_account (
  mac_name TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER NOT NULL,
  agent_started_at INTEGER NOT NULL,
  account_id INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (account_id, mac_name, started_at)
);
INSERT INTO offline_periods_by_account (mac_name, started_at, ended_at, agent_started_at, account_id)
  SELECT mac_name, started_at, ended_at, agent_started_at, account_id FROM offline_periods;
DROP TABLE offline_periods;
ALTER TABLE offline_periods_by_account RENAME TO offline_periods;

CREATE TABLE coverage_rollups_by_account (
  mac_name TEXT NOT NULL,
  hour_start INTEGER NOT NULL,
  awake_minutes INTEGER NOT NULL DEFAULT 0,
  explained_sleep_minutes INTEGER NOT NULL DEFAULT 0,
  unexplained_gap_minutes INTEGER NOT NULL DEFAULT 0,
  offline_minutes INTEGER NOT NULL DEFAULT 0,
  account_id INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (account_id, mac_name, hour_start)
);
INSERT INTO coverage_rollups_by_account
  (mac_name, hour_start, awake_minutes, explained_sleep_minutes, unexplained_gap_minutes, offline_minutes, account_id)
  SELECT mac_name, hour_start, awake_minutes, explained_sleep_minutes, unexplained_gap_minutes, offline_minutes, account_id
  FROM coverage_rollups;
DROP TABLE coverage_rollups;
ALTER TABLE coverage_rollups_by_account RENAME TO coverage_rollups;

CREATE TABLE report_state_by_account (
  account_id INTEGER PRIMARY KEY,
  last_sent_week_key TEXT NOT NULL,
  sent_at INTEGER NOT NULL
);
INSERT INTO report_state_by_account (account_id, last_sent_week_key, sent_at)
  SELECT account_id, last_sent_week_key, sent_at FROM report_state;
DROP TABLE report_state;
ALTER TABLE report_state_by_account RENAME TO report_state;

CREATE TABLE config_baseline_by_account (
  account_id INTEGER PRIMARY KEY,
  config_hash TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
INSERT INTO config_baseline_by_account (account_id, config_hash, snapshot_json, updated_at)
  SELECT account_id, config_hash, snapshot_json, updated_at FROM config_baseline;
DROP TABLE config_baseline;
ALTER TABLE config_baseline_by_account RENAME TO config_baseline;

CREATE TABLE config_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  recipients_json TEXT NOT NULL,
  body TEXT NOT NULL,
  email_retry_at INTEGER NOT NULL
);
CREATE INDEX config_alerts_account_order ON config_alerts (account_id, id);

DROP INDEX idx_heartbeats_mac_received;
DROP INDEX idx_episodes_open;
DROP INDEX invitations_email;
CREATE INDEX heartbeats_account_mac_received ON heartbeats (account_id, mac_name, received_at DESC);
CREATE INDEX episodes_account_open ON episodes (account_id, mac_name, signal, subject, ended_at);
CREATE INDEX episodes_account_ended ON episodes (account_id, ended_at, last_seen_at);
CREATE INDEX sent_emails_account_sent ON sent_emails (account_id, sent_at DESC, id DESC);
CREATE INDEX invitations_account_email ON invitations (account_id, email);
