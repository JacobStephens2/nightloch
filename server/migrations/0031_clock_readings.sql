-- The Clock Ledger reading from a Device's last check-in, as JSON. The next one is compared with it.
-- NULL if that check-in had none.
ALTER TABLE macs ADD COLUMN last_clock_reading TEXT;
