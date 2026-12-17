CREATE TABLE mac_version_changes (
  id INTEGER PRIMARY KEY,
  mac_id TEXT NOT NULL REFERENCES macs(id) ON DELETE CASCADE,
  previous_version TEXT NOT NULL,
  new_version TEXT NOT NULL,
  reported_at INTEGER NOT NULL
);
CREATE INDEX idx_mac_version_changes_mac ON mac_version_changes (mac_id);

-- Capture the transition as part of updating the Mac, even when Heartbeats overlap.
CREATE TRIGGER record_mac_version_change AFTER UPDATE OF agent_version ON macs
WHEN OLD.agent_version IS NOT NULL AND NEW.agent_version IS NOT NULL
  AND OLD.agent_version <> NEW.agent_version
BEGIN
  INSERT INTO mac_version_changes (mac_id, previous_version, new_version, reported_at)
  VALUES (NEW.id, OLD.agent_version, NEW.agent_version, NEW.last_heartbeat_at);
END;
