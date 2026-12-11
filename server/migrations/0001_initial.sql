CREATE TABLE IF NOT EXISTS partners (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  is_primary INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS heartbeats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mac_name TEXT NOT NULL,
  serial TEXT NOT NULL,
  uptime_seconds INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  monitors_json TEXT NOT NULL,
  relay_list_version TEXT,
  active_detections_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_heartbeats_mac_received
  ON heartbeats (mac_name, received_at DESC);

CREATE TABLE IF NOT EXISTS episodes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mac_name TEXT NOT NULL,
  signal TEXT NOT NULL,
  subject TEXT NOT NULL,
  detail TEXT,
  started_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  ended_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_episodes_open
  ON episodes (mac_name, signal, subject, ended_at);

CREATE TABLE IF NOT EXISTS tor_relay_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  version TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  ips_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS gap_state (
  mac_name TEXT PRIMARY KEY,
  alert_sent_at INTEGER
);

CREATE TABLE IF NOT EXISTS monitor_states (
  mac_name TEXT NOT NULL,
  monitor_key TEXT NOT NULL,
  is_healthy INTEGER NOT NULL,
  changed_at INTEGER NOT NULL,
  PRIMARY KEY (mac_name, monitor_key)
);
