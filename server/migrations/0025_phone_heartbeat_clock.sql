-- Pair the last Phone Heartbeat's sending time with its server receipt time.
ALTER TABLE macs ADD COLUMN last_phone_heartbeat_sent_at INTEGER;
