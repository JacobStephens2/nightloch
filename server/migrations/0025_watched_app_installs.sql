ALTER TABLE episodes ADD COLUMN app_change_id TEXT;
ALTER TABLE episodes ADD COLUMN app_removal_id TEXT;
ALTER TABLE episodes ADD COLUMN app_alert_retry_at INTEGER;

CREATE UNIQUE INDEX idx_episodes_app_install ON episodes (mac_id, app_change_id) WHERE app_change_id IS NOT NULL;
CREATE INDEX idx_episodes_app_alert_due ON episodes (app_alert_retry_at) WHERE app_alert_retry_at IS NOT NULL;
CREATE INDEX idx_app_changes_package_time ON app_changes (phone_id, package_name, seen_at_ms);
