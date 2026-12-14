-- Why an Episode is a known false alarm. NULL means it isn't labelled as one.
-- Only migrations set this, so every label is public in the repo's history. Nothing is deleted.
ALTER TABLE episodes ADD COLUMN false_alarm TEXT;

-- Until 2026-12-13 16:15:48Z Nightloch lacked Screen Recording permission, except from
-- 2026-12-11 17:00:20Z to 18:00:43Z. The permission went off seconds before the Heartbeat that
-- said so, hence 18:00:40Z here.
UPDATE episodes SET false_alarm = 'Nightloch lacked Screen Recording permission, so macOS reported every window as hidden'
WHERE signal = 'capture_hidden_window'
  AND started_at < unixepoch('2026-12-13 16:15:48')
  AND NOT (started_at >= unixepoch('2026-12-11 17:00:20') AND started_at < unixepoch('2026-12-11 18:00:40'));

-- Port 22067 is Syncthing's relay port. Until the agent built from #19 was installed, matching
-- ignored the port, and some servers run both kinds of relay.
UPDATE episodes SET false_alarm = 'Syncthing file-sync relay on a server that also runs a Tor relay'
WHERE signal = 'tor_relay_connection' AND subject = 'syncthing' AND detail LIKE '%:22067'
  AND started_at < unixepoch('2026-12-14 05:41:32');

-- The Mac reported this sleep and its power log confirmed it. The server missed that (#20).
UPDATE episodes SET false_alarm = 'The Mac was asleep and had said so'
WHERE signal = 'heartbeat_gap' AND started_at = unixepoch('2026-12-14 02:35:50');

-- That false gap's minutes were also counted as sleep.
UPDATE coverage_rollups SET unexplained_gap_minutes = 0
WHERE hour_start BETWEEN unixepoch('2026-12-14 02:00:00') AND unixepoch('2026-12-14 05:00:00')
  AND explained_sleep_minutes = unexplained_gap_minutes;
