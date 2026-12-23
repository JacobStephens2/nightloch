-- The Mac was asleep from 9:05 to 9:17 AM and 9:35 to 10:40 AM EST, and had no network while
-- awake in between. The same Nightloch process ran throughout, but its wake report arrived
-- before its offline report, so the server never compared the two (#128).
UPDATE episodes SET false_alarm = 'The Mac was asleep or offline, and Nightloch kept running'
WHERE signal = 'heartbeat_gap' AND account_id = 1 AND started_at = unixepoch('2026-12-22 13:52:07');

-- What those minutes would have been if the offline report had arrived first.
WITH fixed (hour_start, asleep, offline) AS (VALUES
  (unixepoch('2026-12-22 13:00:00'), 1, 7),
  (unixepoch('2026-12-22 14:00:00'), 36, 24),
  (unixepoch('2026-12-22 15:00:00'), 41, 1)
)
UPDATE mac_coverage_rollups SET
  explained_sleep_minutes = explained_sleep_minutes + fixed.asleep,
  offline_minutes = offline_minutes + fixed.offline,
  unexplained_gap_minutes = unexplained_gap_minutes - fixed.asleep - fixed.offline
FROM fixed
WHERE mac_coverage_rollups.hour_start = fixed.hour_start
  AND unexplained_gap_minutes >= fixed.asleep + fixed.offline
  AND mac_id = (SELECT mac_id FROM episodes
    WHERE signal = 'heartbeat_gap' AND account_id = 1 AND started_at = unixepoch('2026-12-22 13:52:07'));
