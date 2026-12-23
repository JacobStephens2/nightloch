ALTER TABLE macs ADD COLUMN kind TEXT NOT NULL DEFAULT 'mac' CHECK (kind IN ('mac', 'phone'));
ALTER TABLE heartbeats ADD COLUMN device_kind TEXT NOT NULL DEFAULT 'mac' CHECK (device_kind IN ('mac', 'phone'));
ALTER TABLE mac_coverage_rollups ADD COLUMN device_kind TEXT NOT NULL DEFAULT 'mac' CHECK (device_kind IN ('mac', 'phone'));
ALTER TABLE mac_gap_state ADD COLUMN device_kind TEXT NOT NULL DEFAULT 'mac' CHECK (device_kind IN ('mac', 'phone'));
ALTER TABLE mac_departures ADD COLUMN device_kind TEXT NOT NULL DEFAULT 'mac' CHECK (device_kind IN ('mac', 'phone'));
