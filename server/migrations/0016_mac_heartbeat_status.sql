ALTER TABLE macs ADD COLUMN last_heartbeat_at INTEGER;
ALTER TABLE macs ADD COLUMN last_heartbeat_mac_name TEXT;
ALTER TABLE macs ADD COLUMN agent_version TEXT;

UPDATE macs
SET (last_heartbeat_at, last_heartbeat_mac_name) = (
  SELECT received_at, mac_name FROM heartbeats
  WHERE mac_id = macs.id ORDER BY received_at DESC, id DESC LIMIT 1
);
