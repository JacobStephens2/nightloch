-- The cron runs every minute. Without these, each run reads whole tables (#27).
CREATE INDEX IF NOT EXISTS idx_heartbeats_received ON heartbeats (received_at);
CREATE INDEX IF NOT EXISTS idx_episodes_ended ON episodes (ended_at, last_seen_at);
