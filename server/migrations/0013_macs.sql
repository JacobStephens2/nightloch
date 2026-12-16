CREATE TABLE macs (
  id TEXT PRIMARY KEY NOT NULL,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  signing_key TEXT UNIQUE,
  CHECK ((id = 'legacy' AND account_id = 1 AND signing_key IS NULL)
      OR (id <> 'legacy' AND signing_key IS NOT NULL AND length(signing_key) > 0))
);

-- Only this Mac uses the existing Worker secret. Its old agent can keep sending
-- requests without a Mac ID. Newly enrolled Macs have their own IDs and keys.
INSERT INTO macs (id, account_id) VALUES ('legacy', 1);
CREATE INDEX idx_macs_account ON macs (account_id, id);

ALTER TABLE heartbeats ADD COLUMN mac_id TEXT NOT NULL DEFAULT 'legacy';
ALTER TABLE episodes ADD COLUMN mac_id TEXT NOT NULL DEFAULT 'legacy';
DROP INDEX idx_heartbeats_mac_received;
CREATE INDEX idx_heartbeats_mac_received ON heartbeats (mac_id, received_at DESC, id DESC);
DROP INDEX idx_episodes_open;
CREATE INDEX idx_episodes_open ON episodes (mac_id, signal, subject, ended_at);
CREATE INDEX idx_episodes_account_started ON episodes (account_id, started_at);
CREATE INDEX idx_sent_emails_account_sent ON sent_emails (account_id, sent_at DESC, id DESC);

ALTER TABLE partners RENAME TO old_partners;
CREATE TABLE partners (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  is_primary INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  account_id INTEGER NOT NULL DEFAULT 1 REFERENCES accounts(id),
  UNIQUE (account_id, email)
);
INSERT INTO partners (id, name, email, is_primary, active, account_id)
SELECT id, name, email, is_primary, active, account_id FROM old_partners;
DROP TABLE old_partners;

-- Older rows used the Mac's name as its identity. Keep history and collapse
-- any old names of the existing Mac to the newest row for each piece of state.
ALTER TABLE gap_state RENAME TO old_gap_state;
CREATE TABLE gap_state (
  mac_id TEXT PRIMARY KEY NOT NULL DEFAULT 'legacy',
  account_id INTEGER NOT NULL DEFAULT 1,
  mac_name TEXT NOT NULL,
  alert_sent_at INTEGER,
  gap_started_at INTEGER
);
INSERT INTO gap_state (account_id, mac_name, alert_sent_at, gap_started_at)
SELECT gap.account_id, gap.mac_name, gap.alert_sent_at, gap.gap_started_at
FROM old_gap_state gap
-- A Heartbeat under a newer name may have already ended the silence.
WHERE NOT EXISTS (
  SELECT 1 FROM heartbeats h
  WHERE h.mac_id = 'legacy' AND h.account_id = gap.account_id
    AND h.received_at > COALESCE(gap.gap_started_at, gap.alert_sent_at)
)
ORDER BY gap.alert_sent_at DESC, gap.mac_name LIMIT 1;
DROP TABLE old_gap_state;

ALTER TABLE monitor_states RENAME TO old_monitor_states;
CREATE TABLE monitor_states (
  mac_id TEXT NOT NULL DEFAULT 'legacy',
  account_id INTEGER NOT NULL DEFAULT 1,
  mac_name TEXT NOT NULL,
  monitor_key TEXT NOT NULL,
  is_healthy INTEGER NOT NULL,
  changed_at INTEGER NOT NULL,
  PRIMARY KEY (mac_id, monitor_key)
);
INSERT INTO monitor_states (account_id, mac_name, monitor_key, is_healthy, changed_at)
SELECT account_id, mac_name, monitor_key, is_healthy, changed_at FROM (
  SELECT *, ROW_NUMBER() OVER (PARTITION BY monitor_key ORDER BY changed_at DESC, mac_name) AS newest
  FROM old_monitor_states
) WHERE newest = 1;
DROP TABLE old_monitor_states;

ALTER TABLE power_notices RENAME TO old_power_notices;
CREATE TABLE power_notices (
  mac_id TEXT PRIMARY KEY NOT NULL DEFAULT 'legacy',
  account_id INTEGER NOT NULL DEFAULT 1,
  mac_name TEXT NOT NULL,
  kind TEXT NOT NULL,
  received_at INTEGER NOT NULL
);
INSERT INTO power_notices (account_id, mac_name, kind, received_at)
SELECT notice.account_id, notice.mac_name, notice.kind, notice.received_at
FROM old_power_notices notice
WHERE NOT EXISTS (
  SELECT 1 FROM heartbeats h
  WHERE h.mac_id = 'legacy' AND h.account_id = notice.account_id AND h.received_at > notice.received_at
)
ORDER BY notice.received_at DESC, notice.mac_name LIMIT 1;
DROP TABLE old_power_notices;

ALTER TABLE uninstall_state RENAME TO old_uninstall_state;
CREATE TABLE uninstall_state (
  mac_id TEXT PRIMARY KEY NOT NULL DEFAULT 'legacy',
  account_id INTEGER NOT NULL DEFAULT 1,
  mac_name TEXT NOT NULL,
  uninstalled_at INTEGER NOT NULL
);
INSERT INTO uninstall_state (account_id, mac_name, uninstalled_at)
SELECT account_id, mac_name, uninstalled_at FROM old_uninstall_state
ORDER BY uninstalled_at DESC, mac_name LIMIT 1;
DROP TABLE old_uninstall_state;

ALTER TABLE offline_periods RENAME TO old_offline_periods;
CREATE TABLE offline_periods (
  mac_id TEXT NOT NULL DEFAULT 'legacy',
  account_id INTEGER NOT NULL DEFAULT 1,
  mac_name TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER NOT NULL,
  agent_started_at INTEGER NOT NULL,
  PRIMARY KEY (mac_id, started_at)
);
INSERT INTO offline_periods (account_id, mac_name, started_at, ended_at, agent_started_at)
SELECT account_id, mac_name, started_at, ended_at, agent_started_at FROM (
  SELECT *, ROW_NUMBER() OVER (PARTITION BY started_at ORDER BY ended_at DESC, mac_name) AS newest
  FROM old_offline_periods
) WHERE newest = 1;
DROP TABLE old_offline_periods;

ALTER TABLE coverage_rollups RENAME TO old_coverage_rollups;
CREATE TABLE coverage_rollups (
  mac_id TEXT NOT NULL DEFAULT 'legacy',
  account_id INTEGER NOT NULL DEFAULT 1,
  mac_name TEXT NOT NULL,
  hour_start INTEGER NOT NULL,
  awake_minutes INTEGER NOT NULL DEFAULT 0,
  explained_sleep_minutes INTEGER NOT NULL DEFAULT 0,
  unexplained_gap_minutes INTEGER NOT NULL DEFAULT 0,
  offline_minutes INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (mac_id, hour_start)
);
INSERT INTO coverage_rollups (account_id, mac_name, hour_start, awake_minutes, explained_sleep_minutes, unexplained_gap_minutes, offline_minutes)
SELECT account_id, MAX(mac_name), hour_start, MIN(60, SUM(awake_minutes)), MIN(60, SUM(explained_sleep_minutes)),
       MIN(60, SUM(unexplained_gap_minutes)), MIN(60, SUM(offline_minutes))
FROM old_coverage_rollups GROUP BY account_id, hour_start;
DROP TABLE old_coverage_rollups;
CREATE INDEX idx_coverage_account_hour ON coverage_rollups (account_id, hour_start);

ALTER TABLE config_baseline RENAME TO old_config_baseline;
CREATE TABLE config_baseline (
  account_id INTEGER PRIMARY KEY REFERENCES accounts(id),
  config_hash TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
INSERT INTO config_baseline (account_id, config_hash, snapshot_json, updated_at)
SELECT account_id, config_hash, json_remove(snapshot_json, '$.secrets.HMAC_SECRET'), updated_at FROM old_config_baseline;
DROP TABLE old_config_baseline;

ALTER TABLE report_state RENAME TO old_report_state;
CREATE TABLE report_state (
  account_id INTEGER PRIMARY KEY REFERENCES accounts(id),
  week_key TEXT NOT NULL,
  sent_at INTEGER,
  claim_expires_at INTEGER
);
INSERT INTO report_state (account_id, week_key, sent_at)
SELECT account_id, last_sent_week_key, sent_at FROM old_report_state;
DROP TABLE old_report_state;
