# Dashboard-only delivery for detectors still being tuned

The window-flag and protected-video detectors raised false-alarm Alerts in their first day live: VoiceInk's menu-bar status item, the Dock, Spotify. Each one went to the Partner as an immediate email. A Partner who gets several false alarms a day learns to ignore Alerts, and then a real one is lost too. That costs more than a delayed true positive.

We decided that a detector can be put on **Dashboard-Only Delivery**: its Episodes are recorded as usual and shown on the Partner Dashboard, the weekly Report gives their count with a link, and no Alert is sent. The list is `DASHBOARD_ONLY_SIGNALS` in `server/wrangler.toml`. It starts as `capture_hidden_window` and `protected_video`.

This narrows ADR 0001 ("it only observes and tells the Partners") without breaking it. The Partner is still told, by pull instead of push, and the policy can't change silently:

- The list is part of the server config snapshot. Adding or removing a signal sends every Partner a config-change Alert naming the old and new lists.
- The Dashboard says which detectors are dashboard-only and which still email.
- Tor detections, Heartbeat Gaps, Monitor changes, uninstalls, config changes, and the Report keep emailing. Those are the high-confidence signals that ADR 0001's "silence is a report" depends on.

## Considered Options

- **Pause all Alerts to the Partner** while detectors are tuned. Rejected: Tor and tampering signals are reliable, and pausing them is exactly the silence ADR 0001 treats as a report.
- **Fix every false positive before sending any Alert.** Rejected: tuning needs real-world data over days, and the episodes still have to be visible to the Partner meanwhile.
- **Filter per app on the Mac** (an allowlist of known-safe apps). Partly done for Window Server status items (agent `WindowFlagDetector`). A broad allowlist on the Mac is easy for the Monitored User to grow quietly, so server-side, Partner-visible policy comes first.

## Consequences

- Moving a detector back to Alerts is a one-line change to `DASHBOARD_ONLY_SIGNALS` and a deploy, and that change also alerts the Partner.
- The Dashboard needs sign-in. It uses single-use emailed links for active Partners and the Monitored User, and removing a Partner revokes their sessions at once.
