-- When the Mac says it had no network connection. Used only to explain Heartbeat Gaps (#29).
CREATE TABLE IF NOT EXISTS offline_periods (
  mac_name TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER NOT NULL,
  -- When the daemon that saw it started. A gap it didn't run through stays unexplained.
  agent_started_at INTEGER NOT NULL,
  PRIMARY KEY (mac_name, started_at)
);

-- 1 for a Heartbeat Gap the Mac explained afterwards as offline time.
ALTER TABLE episodes ADD COLUMN explained INTEGER NOT NULL DEFAULT 0;
ALTER TABLE coverage_rollups ADD COLUMN offline_minutes INTEGER NOT NULL DEFAULT 0;

-- The Mac's log shows Wi-Fi dropping at 2:46 PM EST, other apps offline until 2:56 PM,
-- and the same Nightloch process running and trying to send throughout.
UPDATE episodes SET false_alarm = 'The Mac lost its internet connection, and Nightloch kept running'
WHERE signal = 'heartbeat_gap' AND started_at = unixepoch('2026-12-14 19:45:17');

UPDATE coverage_rollups SET offline_minutes = 11, unexplained_gap_minutes = unexplained_gap_minutes - 11
WHERE hour_start = unixepoch('2026-12-14 19:00:00') AND unexplained_gap_minutes >= 11;
