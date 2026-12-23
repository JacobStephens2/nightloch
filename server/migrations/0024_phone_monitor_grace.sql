-- The start of a Phone check's provisional outage, before it counts as failing.
ALTER TABLE mac_monitor_states ADD COLUMN pending_since INTEGER;

-- Keep the Phone's sample time distinct from the receipt used for Coverage.
ALTER TABLE heartbeats ADD COLUMN phone_monitors_observed_at INTEGER;
ALTER TABLE heartbeats ADD COLUMN phone_monitors_pending INTEGER NOT NULL DEFAULT 0;
CREATE INDEX idx_heartbeats_phone_monitors_pending
  ON heartbeats (mac_id, phone_monitors_observed_at, received_at_ms, id) WHERE phone_monitors_pending = 1;
CREATE INDEX idx_heartbeats_phone_monitors_applied
  ON heartbeats (mac_id, phone_monitors_observed_at, received_at_ms, id)
  WHERE phone_monitors_pending = 0 AND phone_monitors_observed_at IS NOT NULL;

-- Guard the read/modify/write of a Phone's checks across overlapping requests.
ALTER TABLE macs ADD COLUMN phone_monitor_revision INTEGER NOT NULL DEFAULT 0;

CREATE TABLE phone_monitor_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mac_id TEXT NOT NULL REFERENCES macs(id) ON DELETE CASCADE,
  mac_name TEXT NOT NULL,
  check_label TEXT NOT NULL,
  is_recovery INTEGER NOT NULL,
  occurred_at INTEGER NOT NULL,
  retry_at INTEGER NOT NULL
);
CREATE INDEX idx_phone_monitor_alerts_device ON phone_monitor_alerts (mac_id, id);
CREATE INDEX idx_phone_monitor_alerts_retry ON phone_monitor_alerts (retry_at, id);
