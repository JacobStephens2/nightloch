ALTER TABLE episodes ADD COLUMN device_admin_alert_retry_at INTEGER;
CREATE INDEX idx_episode_device_admin_alert_retry ON episodes (device_admin_alert_retry_at)
  WHERE device_admin_alert_retry_at IS NOT NULL;

CREATE TABLE device_admin_observations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mac_id TEXT NOT NULL REFERENCES macs(id) ON DELETE CASCADE,
  observed_at REAL NOT NULL,
  received_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('notice', 'disabled', 'enabled')),
  mac_name TEXT NOT NULL,
  UNIQUE (mac_id, observed_at, state)
);
CREATE INDEX idx_device_admin_enabled ON device_admin_observations (mac_id, observed_at, id) WHERE state = 'enabled';
CREATE INDEX idx_device_admin_disabled ON device_admin_observations (mac_id, observed_at, id) WHERE state <> 'enabled';
CREATE INDEX idx_device_admin_observation_received ON device_admin_observations (received_at);

-- Observation IDs disambiguate equal times using the order the Worker received them.
ALTER TABLE episodes ADD COLUMN device_admin_start_observation_id INTEGER;
ALTER TABLE episodes ADD COLUMN device_admin_end_observation_id INTEGER;

ALTER TABLE macs ADD COLUMN first_device_admin_notice_at INTEGER;
CREATE INDEX idx_mac_device_admin_before_heartbeat ON macs (first_device_admin_notice_at)
  WHERE first_device_admin_notice_at IS NOT NULL AND last_heartbeat_at IS NULL;
