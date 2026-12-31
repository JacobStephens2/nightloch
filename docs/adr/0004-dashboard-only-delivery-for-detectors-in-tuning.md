# Dashboard-only delivery for detectors still being tuned

The window-flag and protected-video detectors raised false-alarm Alerts in their first day live: VoiceInk's menu-bar status item, the Dock, Spotify. Each one went to the Partner as an immediate email. A Partner who gets several false alarms a day learns to ignore Alerts, and then a real one is lost too. That costs more than a delayed true positive.

We decided that a detector can be put on **Dashboard-Only Delivery**: its Episodes are recorded as usual and shown on the Partner Dashboard, the weekly Report gives their count with a link, and no Alert is sent. The list is `DASHBOARD_ONLY_SIGNALS` in `server/wrangler.toml`. It starts as `capture_hidden_window` and `protected_video`.

This narrows ADR 0001 ("it only observes and tells the Partners") without breaking it. The Partner is still told, by pull instead of push, and the policy can't change silently:

- The list is part of the server config snapshot. Adding or removing a signal sends every Partner a config-change Alert naming the old and new lists.
- The Dashboard says which detectors are dashboard-only and which still email.
- Tor detections, Monitor changes, uninstalls, config changes, and the Report keep emailing. (Heartbeat Gaps did too until the amendment below.) Those are the high-confidence signals that ADR 0001's "silence is a report" depends on.

## Considered Options

- **Pause all Alerts to the Partner** while detectors are tuned. Rejected: Tor and tampering signals are reliable, and pausing them is exactly the silence ADR 0001 treats as a report.
- **Fix every false positive before sending any Alert.** Rejected: tuning needs real-world data over days, and the episodes still have to be visible to the Partner meanwhile.
- **Filter per app on the Mac** (an allowlist of known-safe apps). Partly done for Window Server status items (agent `WindowFlagDetector`). A broad allowlist on the Mac is easy for the Monitored User to grow quietly, so server-side, Partner-visible policy comes first.

## Consequences

- Moving a detector back to Alerts is a one-line change to `DASHBOARD_ONLY_SIGNALS` and a deploy, and that change also alerts the Partner.
- The Dashboard needs sign-in. It uses single-use emailed links for active Partners and the Monitored User, and removing a Partner revokes their sessions at once.

## Amendment, 2026-12-13: Heartbeat Gaps join the list while sleep handling is proven

Heartbeat Gaps were kept on email as a high-confidence signal. They weren't one: the daemon didn't report sleep, then its first sleep reporting was wrong in two ways, and each closed-lid night emailed the Partner dozens of false Alerts. `heartbeat_gap` is now on the list.

The cost is real. A gap is how a killed or removed agent shows up, and until this is reversed the Partner sees that only on the Dashboard and as a count in the Report. Each gap is recorded with its start, end, and delivery, and an ongoing gap shows at the top of the Dashboard.

**Reverse this** after three closed-lid nights in a row with no false gap on the Dashboard: remove `heartbeat_gap` from `DASHBOARD_ONLY_SIGNALS` and deploy.

## Amendment, 2026-12-13: everything that has raised a false alarm is dashboard-only

Two more sources emailed the Partner false alarms. Syncthing's relays share servers with Tor relays, and `tor_relay_connection` matches on address without port, so file syncing raised four. Nightloch's check on its own user agent misfired during closed-lid sleep. `tor_relay_connection`, `relay_list_stale`, and a new `nightloch_health` signal (user agent reachable, Nightloch's Screen Recording permission) are now on the list.

Still emailed, because none has raised a known false alarm and each is rare: a Tor/Arti process running, EverAccountable or SIP stopping or recovering, an uninstall, a server config change, and the weekly Report. Pausing those too is still rejected, for the reason given above.

The cost: Tor under a renamed process shows only as a relay connection, so until this is reversed it reaches the Partner only on the Dashboard and in the Report's count.

**Reverse this** for `tor_relay_connection` and `relay_list_stale` once relay matching checks address and port and a week passes with no false match, and for `nightloch_health` along with `heartbeat_gap`.

## Amendment, 2026-12-14: false alarms are labelled, not deleted

By this date 214 of the Dashboard's 217 Episodes were false alarms, and the two about an actual `tor` process sat underneath them. The Dashboard now leads with what needs attention and what needs a conversation, and sets Known False Alarms apart in collapsed groups.

- **Labels come only from migrations in this repo.** The agent can't set one and the Dashboard has no button for it, because the Monitored User could use either to dismiss a real Episode. Nothing is deleted.
- **Without Screen Recording permission, the agent no longer reports hidden windows.** macOS then reports every window as hidden, so the detections carried no information. The failed permission check shows at the top of the Dashboard instead. While `nightloch_health` is on Dashboard-Only Delivery, losing the permission is not emailed.
- **EverAccountable and SIP outages are now Episodes too** (`monitor_down`). They still always email.

Which signals are emailed did not change.

## Amendment, 2026-12-14: a Partner can mark an Episode as talked about

An entry stayed under "Needs a conversation" for 14 days even after the conversation. A signed-in Partner can now mark a finished one as Talked About. It moves to its own section with the Partner's name and the time, and the Partner can move it back.

**The Monitored User can't set the mark.** They see that the entry is waiting for a Partner, and the server refuses the request from their session, even if their address is also registered as a Partner. A button they could press would clear a real Episode with no conversation behind it.

This stops dismissal through the Dashboard only. The Monitored User runs the server and could still edit the database directly.

## Amendment, 2026-12-22: delivery for Phone checks

Phone EverAccountable outages that pass the ten-minute grace period always email. Separate-space detections and loss of a Phone's battery exemption use Dashboard-Only Delivery. The Dashboard explains these rules. The server ignores Phone EverAccountable and separate-space entries in `DASHBOARD_ONLY_SIGNALS`. The `nightloch_health` setting controls Mac health checks.

## Amendment, 2026-12-24: a brief EverAccountable stop on a Mac isn't emailed

EverAccountable crashed on a Mac, and macOS restarted it about three seconds later. A check-in landed in those seconds, so Partners got a "stopped" email, and a "recovered" email a minute after it. The Alert was true, but it read as tampering. Phones already wait ten minutes before counting EverAccountable as off.

When a Mac first reports EverAccountable isn't running, the server now records the Episode as Dashboard-Only and holds the Alert. **It's emailed if any of these is true:**

- EverAccountable is still off at the next check-in, about a minute later.
- No check-in settles it within two minutes. Going silent after the stop doesn't cancel the Alert, and neither does a sleep or shutdown notice.
- EverAccountable had already stopped on that Mac in the past 24 hours. That emails at once.

Otherwise the Episode stays on the Dashboard under "Needs a conversation" and in the Report's count. SIP, EverAccountable's Screen Recording permission, and a reading that goes missing still email at once.

The cost: someone can stop EverAccountable for under a minute, once a day, and Partners see it only on the Dashboard. We accepted that because the check only samples once a minute, so it never caught every stop that short. Ten minutes, as on Phones, was rejected: a Mac's check-ins are more frequent, and ten unwatched minutes is too long.

Partners of every Account get a config-change Alert describing the rule when it takes effect, and again if its limits change.

## Amendment, 2026-12-30: a Mac that never had EverAccountable isn't reported for it

A new Mac without EverAccountable emailed its Partners at the first check-in to say it had "stopped", and again once Full Disk Access showed it had no Screen Recording permission. The Dashboard then showed both as failing for good. Someone who uses another Monitor started with two false Alerts.

The server now ignores both EverAccountable checks on a Mac until it sees a sign of EverAccountable there: the process running, or its Screen Recording permission. After that, every rule above applies, and the server remembers it until the Mac leaves the Account. A Mac that has the permission but not the process still emails at once, because EverAccountable was there and is off. Phones already waited for a first healthy reading.

**The absence is stated, not hidden.** The Dashboard's summary and the weekly Report's Monitor States say EverAccountable hasn't been seen on that Mac.

The cost: someone who removes EverAccountable and its permission before adding the Mac isn't the subject of an Alert. Partners learn it from the Dashboard and the Report.

Macs already enrolled keep their recorded checks, so nothing changes for them and no config-change Alert is sent. One that already raised this false Alert still shows as failing until EverAccountable runs there.
