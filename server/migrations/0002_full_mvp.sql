ALTER TABLE gap_state ADD COLUMN gap_started_at INTEGER;

CREATE TABLE IF NOT EXISTS power_notices (
  mac_name TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  received_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS uninstall_state (
  mac_name TEXT PRIMARY KEY,
  uninstalled_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS config_baseline (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  config_hash TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS coverage_rollups (
  mac_name TEXT NOT NULL,
  hour_start INTEGER NOT NULL,
  awake_minutes INTEGER NOT NULL DEFAULT 0,
  explained_sleep_minutes INTEGER NOT NULL DEFAULT 0,
  unexplained_gap_minutes INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (mac_name, hour_start)
);

CREATE TABLE IF NOT EXISTS report_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_sent_week_key TEXT NOT NULL,
  sent_at INTEGER NOT NULL
);
