-- Tor relay addresses with ports ("1.2.3.4:443", "[2001:db8::1]:443"), as a JSON array.
-- NULL until the first hourly refresh after this migration.
ALTER TABLE tor_relay_state ADD COLUMN endpoints_json TEXT;
