ALTER TABLE heartbeats ADD COLUMN agent_version TEXT;
CREATE INDEX idx_heartbeats_mac_version_time ON heartbeats (mac_id, received_at, id)
  WHERE agent_version IS NOT NULL;

CREATE TABLE mac_version_changes (
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  mac_id TEXT NOT NULL,
  mac_name TEXT NOT NULL,
  reported_at INTEGER NOT NULL,
  heartbeat_id INTEGER NOT NULL,
  previous_version TEXT,
  new_version TEXT NOT NULL,
  PRIMARY KEY (account_id, mac_id, reported_at, heartbeat_id)
);
CREATE INDEX idx_mac_version_changes_account ON mac_version_changes (account_id, reported_at DESC, heartbeat_id DESC);

-- A row without a previous version is the baseline, including for Macs that
-- already reported a version. Keep it and the changes after raw Heartbeats age out.
INSERT INTO mac_version_changes (account_id, mac_id, mac_name, reported_at, heartbeat_id, new_version)
SELECT account_id, id, COALESCE(last_heartbeat_mac_name, name, id), last_heartbeat_at, 0, agent_version
FROM macs WHERE agent_version IS NOT NULL AND last_heartbeat_at IS NOT NULL;

-- An earlier Heartbeat can finish writing after a later one. Record the
-- incoming change and repair the next versioned Heartbeat's change in the same write.
CREATE TRIGGER record_mac_version_change AFTER INSERT ON heartbeats
WHEN NEW.agent_version IS NOT NULL
  AND EXISTS (SELECT 1 FROM macs WHERE id = NEW.mac_id AND account_id = NEW.account_id)
BEGIN
  INSERT INTO mac_version_changes (account_id, mac_id, mac_name, reported_at, heartbeat_id, previous_version, new_version)
  SELECT NEW.account_id, NEW.mac_id, NEW.mac_name, NEW.received_at, NEW.id, prior.version, NEW.agent_version
  FROM (
    SELECT (
      SELECT new_version FROM mac_version_changes
      WHERE account_id = NEW.account_id AND mac_id = NEW.mac_id
        AND (reported_at, heartbeat_id) < (NEW.received_at, NEW.id)
      ORDER BY reported_at DESC, heartbeat_id DESC LIMIT 1
    ) AS version
  ) prior
  WHERE prior.version IS NOT NEW.agent_version;

  DELETE FROM mac_version_changes
  WHERE account_id = NEW.account_id AND mac_id = NEW.mac_id AND new_version = NEW.agent_version
    AND (reported_at, heartbeat_id) = (
      SELECT received_at, id FROM heartbeats
      WHERE account_id = NEW.account_id AND mac_id = NEW.mac_id AND agent_version IS NOT NULL
        AND (received_at, id) > (NEW.received_at, NEW.id)
      ORDER BY received_at, id LIMIT 1
    );

  INSERT INTO mac_version_changes (account_id, mac_id, mac_name, reported_at, heartbeat_id, previous_version, new_version)
  SELECT NEW.account_id, NEW.mac_id, next.mac_name, next.received_at, next.id, NEW.agent_version, next.agent_version
  FROM (
    SELECT id, mac_name, received_at, agent_version FROM heartbeats
    WHERE account_id = NEW.account_id AND mac_id = NEW.mac_id AND agent_version IS NOT NULL
      AND (received_at, id) > (NEW.received_at, NEW.id)
    ORDER BY received_at, id LIMIT 1
  ) next
  WHERE next.agent_version <> NEW.agent_version
  ON CONFLICT (account_id, mac_id, reported_at, heartbeat_id) DO UPDATE SET previous_version = excluded.previous_version;
END;
