ALTER TABLE episodes ADD COLUMN device_admin_alert_retry_at INTEGER;
CREATE INDEX idx_episode_device_admin_alert_retry ON episodes (device_admin_alert_retry_at)
  WHERE device_admin_alert_retry_at IS NOT NULL;
