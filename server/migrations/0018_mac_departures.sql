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
CREATE INDEX idx_mac_departures_due ON mac_departures (ends_at) WHERE outcome IS NULL AND start_notified = 1;
CREATE INDEX idx_mac_departures_notice ON mac_departures (notice_retry_at) WHERE notice_retry_at IS NOT NULL;

-- A Gap can still have an Alert waiting for delivery when the Mac leaves.
ALTER TABLE mac_gap_state ADD COLUMN departure_ended_at INTEGER;
CREATE INDEX idx_gap_state_departure_ended ON mac_gap_state (departure_ended_at) WHERE departure_ended_at IS NOT NULL;
