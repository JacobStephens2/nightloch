ALTER TABLE episodes ADD COLUMN device_admin_alert_retry_at INTEGER;
CREATE INDEX idx_episode_device_admin_alert_retry ON episodes (device_admin_alert_retry_at)
  WHERE device_admin_alert_retry_at IS NOT NULL;

ALTER TABLE heartbeats ADD COLUMN device_admin_enabled_at INTEGER;
CREATE INDEX idx_heartbeat_device_admin_recovery ON heartbeats (mac_id, device_admin_enabled_at)
  WHERE device_admin_enabled_at IS NOT NULL;

ALTER TABLE macs ADD COLUMN first_device_admin_notice_at INTEGER;
CREATE INDEX idx_mac_device_admin_before_heartbeat ON macs (first_device_admin_notice_at)
  WHERE first_device_admin_notice_at IS NOT NULL AND last_heartbeat_at IS NULL;
