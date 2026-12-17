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
CREATE INDEX idx_heartbeats_mac_id_received ON heartbeats (mac_id, received_at DESC, id DESC);
CREATE INDEX idx_episodes_mac_open ON episodes (mac_id, signal, subject, ended_at);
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
CREATE TABLE mac_gap_state (
  mac_id TEXT PRIMARY KEY NOT NULL DEFAULT 'legacy',
  account_id INTEGER NOT NULL DEFAULT 1,
  mac_name TEXT NOT NULL,
  alert_sent_at INTEGER,
  gap_started_at INTEGER
);
INSERT INTO mac_gap_state (account_id, mac_name, alert_sent_at, gap_started_at)
SELECT gap.account_id, gap.mac_name, gap.alert_sent_at, gap.gap_started_at
FROM gap_state gap
-- A Heartbeat under a newer name may have already ended the silence.
WHERE NOT EXISTS (
  SELECT 1 FROM heartbeats h
  WHERE h.mac_id = 'legacy' AND h.account_id = gap.account_id
    AND h.received_at > COALESCE(gap.gap_started_at, gap.alert_sent_at)
)
ORDER BY gap.alert_sent_at DESC, gap.mac_name LIMIT 1;

CREATE TABLE mac_monitor_states (
  mac_id TEXT NOT NULL DEFAULT 'legacy',
  account_id INTEGER NOT NULL DEFAULT 1,
  mac_name TEXT NOT NULL,
  monitor_key TEXT NOT NULL,
  is_healthy INTEGER NOT NULL,
  changed_at INTEGER NOT NULL,
  PRIMARY KEY (mac_id, monitor_key)
);
INSERT INTO mac_monitor_states (account_id, mac_name, monitor_key, is_healthy, changed_at)
SELECT account_id, mac_name, monitor_key, is_healthy, changed_at FROM (
  SELECT *, ROW_NUMBER() OVER (PARTITION BY monitor_key ORDER BY changed_at DESC, mac_name) AS newest
  FROM monitor_states
) WHERE newest = 1;

CREATE TABLE mac_power_notices (
  mac_id TEXT PRIMARY KEY NOT NULL DEFAULT 'legacy',
  account_id INTEGER NOT NULL DEFAULT 1,
  mac_name TEXT NOT NULL,
  kind TEXT NOT NULL,
  received_at INTEGER NOT NULL
);
INSERT INTO mac_power_notices (account_id, mac_name, kind, received_at)
SELECT notice.account_id, notice.mac_name, notice.kind, notice.received_at
FROM power_notices notice
WHERE NOT EXISTS (
  SELECT 1 FROM heartbeats h
  WHERE h.mac_id = 'legacy' AND h.account_id = notice.account_id AND h.received_at > notice.received_at
)
ORDER BY notice.received_at DESC, notice.mac_name LIMIT 1;

CREATE TABLE mac_uninstall_state (
  mac_id TEXT PRIMARY KEY NOT NULL DEFAULT 'legacy',
  account_id INTEGER NOT NULL DEFAULT 1,
  mac_name TEXT NOT NULL,
  uninstalled_at INTEGER NOT NULL
);
INSERT INTO mac_uninstall_state (account_id, mac_name, uninstalled_at)
SELECT account_id, mac_name, uninstalled_at FROM uninstall_state
ORDER BY uninstalled_at DESC, mac_name LIMIT 1;

CREATE TABLE mac_offline_periods (
  mac_id TEXT NOT NULL DEFAULT 'legacy',
  account_id INTEGER NOT NULL DEFAULT 1,
  mac_name TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER NOT NULL,
  agent_started_at INTEGER NOT NULL,
  PRIMARY KEY (mac_id, started_at)
);
INSERT INTO mac_offline_periods (account_id, mac_name, started_at, ended_at, agent_started_at)
SELECT account_id, mac_name, started_at, ended_at, agent_started_at FROM (
  SELECT *, ROW_NUMBER() OVER (PARTITION BY started_at ORDER BY ended_at DESC, mac_name) AS newest
  FROM offline_periods
) WHERE newest = 1;

CREATE TABLE mac_coverage_rollups (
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
INSERT INTO mac_coverage_rollups (account_id, mac_name, hour_start, awake_minutes, explained_sleep_minutes, unexplained_gap_minutes, offline_minutes)
SELECT account_id, MAX(mac_name), hour_start, MIN(60, SUM(awake_minutes)), MIN(60, SUM(explained_sleep_minutes)),
       MIN(60, SUM(unexplained_gap_minutes)), MIN(60, SUM(offline_minutes))
FROM coverage_rollups GROUP BY account_id, hour_start;
CREATE INDEX idx_coverage_account_hour ON mac_coverage_rollups (account_id, hour_start);

CREATE TABLE account_config_baseline (
  account_id INTEGER PRIMARY KEY REFERENCES accounts(id),
  config_hash TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
INSERT INTO account_config_baseline (account_id, config_hash, snapshot_json, updated_at)
SELECT account_id, config_hash, json_remove(snapshot_json, '$.secrets.HMAC_SECRET'), updated_at FROM config_baseline;

CREATE TABLE account_report_state (
  account_id INTEGER PRIMARY KEY REFERENCES accounts(id),
  week_key TEXT NOT NULL,
  sent_at INTEGER,
  claim_expires_at INTEGER
);
INSERT INTO account_report_state (account_id, week_key, sent_at)
SELECT account_id, last_sent_week_key, sent_at FROM report_state;

-- Keep the running Worker functional between schema migration and Worker deployment.
-- Mirror its state writes into the tables the Account-aware Worker will use.
CREATE INDEX idx_legacy_coverage_hour ON coverage_rollups (hour_start);

CREATE TRIGGER bridge_gap_state_insert AFTER INSERT ON gap_state BEGIN
  INSERT INTO mac_gap_state (account_id, mac_name, alert_sent_at, gap_started_at)
  VALUES (NEW.account_id, NEW.mac_name, NEW.alert_sent_at, NEW.gap_started_at)
  ON CONFLICT (mac_id) DO UPDATE SET mac_name = excluded.mac_name, alert_sent_at = excluded.alert_sent_at, gap_started_at = excluded.gap_started_at
  WHERE COALESCE(excluded.gap_started_at, excluded.alert_sent_at) >= COALESCE(mac_gap_state.gap_started_at, mac_gap_state.alert_sent_at, 0);
END;

CREATE TRIGGER bridge_gap_state_update AFTER UPDATE ON gap_state BEGIN
  INSERT INTO mac_gap_state (account_id, mac_name, alert_sent_at, gap_started_at)
  VALUES (NEW.account_id, NEW.mac_name, NEW.alert_sent_at, NEW.gap_started_at)
  ON CONFLICT (mac_id) DO UPDATE SET mac_name = excluded.mac_name, alert_sent_at = excluded.alert_sent_at, gap_started_at = excluded.gap_started_at
  WHERE COALESCE(excluded.gap_started_at, excluded.alert_sent_at) >= COALESCE(mac_gap_state.gap_started_at, mac_gap_state.alert_sent_at, 0);
END;

CREATE TRIGGER bridge_gap_state_delete AFTER DELETE ON gap_state BEGIN
  DELETE FROM mac_gap_state WHERE mac_id = 'legacy' AND mac_name = OLD.mac_name
    AND gap_started_at IS OLD.gap_started_at AND alert_sent_at IS OLD.alert_sent_at;
END;

CREATE TRIGGER bridge_monitor_states_insert AFTER INSERT ON monitor_states BEGIN
  INSERT INTO mac_monitor_states (account_id, mac_name, monitor_key, is_healthy, changed_at)
  VALUES (NEW.account_id, NEW.mac_name, NEW.monitor_key, NEW.is_healthy, NEW.changed_at)
  ON CONFLICT (mac_id, monitor_key) DO UPDATE SET mac_name = excluded.mac_name, is_healthy = excluded.is_healthy, changed_at = excluded.changed_at
  WHERE excluded.changed_at >= mac_monitor_states.changed_at;
END;

CREATE TRIGGER bridge_monitor_states_update AFTER UPDATE ON monitor_states BEGIN
  INSERT INTO mac_monitor_states (account_id, mac_name, monitor_key, is_healthy, changed_at)
  VALUES (NEW.account_id, NEW.mac_name, NEW.monitor_key, NEW.is_healthy, NEW.changed_at)
  ON CONFLICT (mac_id, monitor_key) DO UPDATE SET mac_name = excluded.mac_name, is_healthy = excluded.is_healthy, changed_at = excluded.changed_at
  WHERE excluded.changed_at >= mac_monitor_states.changed_at;
END;

CREATE TRIGGER bridge_monitor_states_delete AFTER DELETE ON monitor_states BEGIN
  DELETE FROM mac_monitor_states WHERE mac_id = 'legacy' AND mac_name = OLD.mac_name
    AND monitor_key = OLD.monitor_key AND changed_at = OLD.changed_at;
END;

CREATE TRIGGER bridge_power_notices_insert AFTER INSERT ON power_notices BEGIN
  INSERT INTO mac_power_notices (account_id, mac_name, kind, received_at)
  VALUES (NEW.account_id, NEW.mac_name, NEW.kind, NEW.received_at)
  ON CONFLICT (mac_id) DO UPDATE SET mac_name = excluded.mac_name, kind = excluded.kind, received_at = excluded.received_at
  WHERE excluded.received_at >= mac_power_notices.received_at;
END;

CREATE TRIGGER bridge_power_notices_update AFTER UPDATE ON power_notices BEGIN
  INSERT INTO mac_power_notices (account_id, mac_name, kind, received_at)
  VALUES (NEW.account_id, NEW.mac_name, NEW.kind, NEW.received_at)
  ON CONFLICT (mac_id) DO UPDATE SET mac_name = excluded.mac_name, kind = excluded.kind, received_at = excluded.received_at
  WHERE excluded.received_at >= mac_power_notices.received_at;
END;

CREATE TRIGGER bridge_power_notices_delete AFTER DELETE ON power_notices BEGIN
  DELETE FROM mac_power_notices WHERE mac_id = 'legacy' AND mac_name = OLD.mac_name AND received_at = OLD.received_at;
END;

CREATE TRIGGER bridge_uninstall_state_insert AFTER INSERT ON uninstall_state BEGIN
  INSERT INTO mac_uninstall_state (account_id, mac_name, uninstalled_at)
  VALUES (NEW.account_id, NEW.mac_name, NEW.uninstalled_at)
  ON CONFLICT (mac_id) DO UPDATE SET mac_name = excluded.mac_name, uninstalled_at = excluded.uninstalled_at
  WHERE excluded.uninstalled_at >= mac_uninstall_state.uninstalled_at;
END;

CREATE TRIGGER bridge_uninstall_state_update AFTER UPDATE ON uninstall_state BEGIN
  INSERT INTO mac_uninstall_state (account_id, mac_name, uninstalled_at)
  VALUES (NEW.account_id, NEW.mac_name, NEW.uninstalled_at)
  ON CONFLICT (mac_id) DO UPDATE SET mac_name = excluded.mac_name, uninstalled_at = excluded.uninstalled_at
  WHERE excluded.uninstalled_at >= mac_uninstall_state.uninstalled_at;
END;

CREATE TRIGGER bridge_uninstall_state_delete AFTER DELETE ON uninstall_state BEGIN
  DELETE FROM mac_uninstall_state WHERE mac_id = 'legacy' AND mac_name = OLD.mac_name AND uninstalled_at = OLD.uninstalled_at;
END;

CREATE TRIGGER bridge_offline_periods_insert AFTER INSERT ON offline_periods BEGIN
  INSERT INTO mac_offline_periods (account_id, mac_name, started_at, ended_at, agent_started_at)
  VALUES (NEW.account_id, NEW.mac_name, NEW.started_at, NEW.ended_at, NEW.agent_started_at)
  ON CONFLICT (mac_id, started_at) DO UPDATE SET mac_name = excluded.mac_name, ended_at = excluded.ended_at, agent_started_at = excluded.agent_started_at
  WHERE excluded.ended_at >= mac_offline_periods.ended_at;
END;

CREATE TRIGGER bridge_offline_periods_update AFTER UPDATE ON offline_periods BEGIN
  INSERT INTO mac_offline_periods (account_id, mac_name, started_at, ended_at, agent_started_at)
  VALUES (NEW.account_id, NEW.mac_name, NEW.started_at, NEW.ended_at, NEW.agent_started_at)
  ON CONFLICT (mac_id, started_at) DO UPDATE SET mac_name = excluded.mac_name, ended_at = excluded.ended_at, agent_started_at = excluded.agent_started_at
  WHERE excluded.ended_at >= mac_offline_periods.ended_at;
END;

CREATE TRIGGER bridge_offline_periods_delete AFTER DELETE ON offline_periods BEGIN
  DELETE FROM mac_offline_periods WHERE mac_id = 'legacy' AND mac_name = OLD.mac_name
    AND started_at = OLD.started_at AND ended_at = OLD.ended_at;
END;

CREATE TRIGGER bridge_config_baseline_insert AFTER INSERT ON config_baseline BEGIN
  INSERT INTO account_config_baseline (account_id, config_hash, snapshot_json, updated_at)
  VALUES (NEW.account_id, NEW.config_hash, json_remove(NEW.snapshot_json, '$.secrets.HMAC_SECRET'), NEW.updated_at)
  ON CONFLICT (account_id) DO UPDATE SET config_hash = excluded.config_hash, snapshot_json = excluded.snapshot_json, updated_at = excluded.updated_at
  WHERE excluded.updated_at >= account_config_baseline.updated_at;
END;

CREATE TRIGGER bridge_config_baseline_update AFTER UPDATE ON config_baseline BEGIN
  INSERT INTO account_config_baseline (account_id, config_hash, snapshot_json, updated_at)
  VALUES (NEW.account_id, NEW.config_hash, json_remove(NEW.snapshot_json, '$.secrets.HMAC_SECRET'), NEW.updated_at)
  ON CONFLICT (account_id) DO UPDATE SET config_hash = excluded.config_hash, snapshot_json = excluded.snapshot_json, updated_at = excluded.updated_at
  WHERE excluded.updated_at >= account_config_baseline.updated_at;
END;

CREATE TRIGGER bridge_report_state_insert AFTER INSERT ON report_state BEGIN
  INSERT INTO account_report_state (account_id, week_key, sent_at)
  VALUES (NEW.account_id, NEW.last_sent_week_key, NEW.sent_at)
  ON CONFLICT (account_id) DO UPDATE SET week_key = excluded.week_key, sent_at = excluded.sent_at
  WHERE excluded.sent_at >= account_report_state.sent_at;
END;

CREATE TRIGGER bridge_report_state_update AFTER UPDATE ON report_state BEGIN
  INSERT INTO account_report_state (account_id, week_key, sent_at)
  VALUES (NEW.account_id, NEW.last_sent_week_key, NEW.sent_at)
  ON CONFLICT (account_id) DO UPDATE SET week_key = excluded.week_key, sent_at = excluded.sent_at
  WHERE excluded.sent_at >= account_report_state.sent_at;
END;

CREATE TRIGGER bridge_coverage_rollups_insert AFTER INSERT ON coverage_rollups BEGIN
  INSERT INTO mac_coverage_rollups (account_id, mac_name, hour_start, awake_minutes, explained_sleep_minutes, unexplained_gap_minutes, offline_minutes)
  SELECT NEW.account_id, NEW.mac_name, NEW.hour_start, MIN(60, SUM(awake_minutes)), MIN(60, SUM(explained_sleep_minutes)), MIN(60, SUM(unexplained_gap_minutes)), MIN(60, SUM(offline_minutes))
  FROM coverage_rollups WHERE hour_start = NEW.hour_start
  ON CONFLICT (mac_id, hour_start) DO UPDATE SET
    awake_minutes = MAX(mac_coverage_rollups.awake_minutes, excluded.awake_minutes),
    explained_sleep_minutes = MAX(mac_coverage_rollups.explained_sleep_minutes, excluded.explained_sleep_minutes),
    unexplained_gap_minutes = MAX(mac_coverage_rollups.unexplained_gap_minutes, excluded.unexplained_gap_minutes),
    offline_minutes = MAX(mac_coverage_rollups.offline_minutes, excluded.offline_minutes);
END;

CREATE TRIGGER bridge_coverage_rollups_update AFTER UPDATE ON coverage_rollups BEGIN
  INSERT INTO mac_coverage_rollups (account_id, mac_name, hour_start, awake_minutes, explained_sleep_minutes, unexplained_gap_minutes, offline_minutes)
  SELECT NEW.account_id, NEW.mac_name, NEW.hour_start, MIN(60, SUM(awake_minutes)), MIN(60, SUM(explained_sleep_minutes)), MIN(60, SUM(unexplained_gap_minutes)), MIN(60, SUM(offline_minutes))
  FROM coverage_rollups WHERE hour_start = NEW.hour_start
  ON CONFLICT (mac_id, hour_start) DO UPDATE SET
    awake_minutes = MAX(mac_coverage_rollups.awake_minutes, excluded.awake_minutes),
    explained_sleep_minutes = MAX(mac_coverage_rollups.explained_sleep_minutes, excluded.explained_sleep_minutes),
    unexplained_gap_minutes = MAX(mac_coverage_rollups.unexplained_gap_minutes, excluded.unexplained_gap_minutes),
    offline_minutes = MAX(mac_coverage_rollups.offline_minutes, excluded.offline_minutes);
END;

CREATE TRIGGER bridge_coverage_rollups_delete AFTER DELETE ON coverage_rollups BEGIN
  DELETE FROM mac_coverage_rollups WHERE mac_id = 'legacy' AND hour_start = OLD.hour_start
    AND NOT EXISTS (SELECT 1 FROM coverage_rollups WHERE hour_start = OLD.hour_start);
END;
