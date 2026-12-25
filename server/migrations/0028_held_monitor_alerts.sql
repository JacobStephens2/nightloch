-- When a held "EverAccountable stopped" Alert must go out. Cleared if it's running again by the next check-in.
ALTER TABLE episodes ADD COLUMN monitor_alert_due_at INTEGER;
CREATE INDEX idx_episodes_monitor_alert_due ON episodes (monitor_alert_due_at) WHERE monitor_alert_due_at IS NOT NULL;
