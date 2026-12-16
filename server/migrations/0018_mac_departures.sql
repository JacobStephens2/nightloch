CREATE TABLE mac_departures (
  id TEXT PRIMARY KEY NOT NULL,
  mac_id TEXT NOT NULL,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  mac_label TEXT NOT NULL,
  ends_at INTEGER NOT NULL,
  outcome TEXT CHECK (outcome IN ('cancelled', 'completed')),
  start_notified INTEGER NOT NULL DEFAULT 0,
  notice_retry_at INTEGER
);

CREATE UNIQUE INDEX idx_mac_departures_active ON mac_departures (mac_id) WHERE outcome IS NULL;
CREATE INDEX idx_mac_departures_due ON mac_departures (ends_at) WHERE outcome IS NULL;
CREATE INDEX idx_mac_departures_notice ON mac_departures (notice_retry_at) WHERE notice_retry_at IS NOT NULL;
