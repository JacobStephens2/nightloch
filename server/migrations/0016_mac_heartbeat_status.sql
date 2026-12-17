ALTER TABLE macs ADD COLUMN last_heartbeat_at INTEGER;
ALTER TABLE macs ADD COLUMN last_heartbeat_mac_name TEXT;
ALTER TABLE macs ADD COLUMN agent_version TEXT;

UPDATE macs
SET (last_heartbeat_at, last_heartbeat_mac_name) = (
  SELECT received_at, mac_name FROM heartbeats
  WHERE mac_id = macs.id ORDER BY received_at DESC, id DESC LIMIT 1
);

-- The legacy Worker writes Heartbeats without refreshing the registered Mac.
CREATE TRIGGER bridge_legacy_heartbeat AFTER INSERT ON heartbeats WHEN NEW.mac_id = 'legacy' BEGIN
  UPDATE macs SET first_reported_at = MIN(COALESCE(first_reported_at, NEW.received_at), NEW.received_at),
    last_heartbeat_at = NEW.received_at, last_heartbeat_mac_name = NEW.mac_name
  WHERE id = 'legacy' AND (last_heartbeat_at IS NULL OR last_heartbeat_at <= NEW.received_at);
END;
