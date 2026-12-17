-- A recovered Mac can still have an undelivered opening Heartbeat Gap Alert.
ALTER TABLE episodes ADD COLUMN gap_alert_retry_at INTEGER;
CREATE INDEX idx_episode_gap_alert_retry ON episodes (gap_alert_retry_at)
  WHERE gap_alert_retry_at IS NOT NULL;
