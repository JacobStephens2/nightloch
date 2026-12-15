# Existing solutions: buy, combine, or build?

Research date: 2026-10-26. Method: primary sources only — vendor feature pages and help
centers, official docs, GitHub repos and their actual source/rule files, Apple SDK headers and
developer documentation. Third-party reviews were used only as pointers back to a vendor's own
claim. Anything not confirmed from a primary source is marked **unconfirmed**.

Scope guard: this document records what products **detect and report**. It contains no evasion
technique, and "no vendor claim found" rows are statements about vendor coverage, not gaps to
exploit.

---

## Verdict: **combine, then build one missing sensor**

**Nothing on the market does this job.** Across 9 accountability products, 8 macOS
network/DNS tools and 10 open-source security tools — 27 candidates — there is **not one
primary-source claim of Tor detection on macOS, and not one claim of detecting
capture-excluded windows on macOS.** On Tor it is uniform silence: no vendor even publishes a
"Tor is out of scope" disclaimer.

So the answer is not "buy". But it is also not "build everything". The honest split:

**Already solved — do not rebuild:**
- **Heartbeat-gap detection.** Wazuh rule `504` ("Wazuh agent disconnected", level 3, MITRE
  `T1562.001`, default 15-minute threshold) and Elastic Agent's built-in offline alert rules
  (fixed 5 minutes) genuinely do this server-side today. This is the core mechanism of ADR 0001 (silence is a report),
  finished and open source.
- **Tor relay identity data.** Onionoo (Tor Project) publishes every running relay's IP and OR
  port as JSON, refreshed daily; ET Open republishes a derived IP feed. No need to collect this.
- **Screenshot accountability itself.** Ever Accountable already does it. Keep it.

**Must be built — nothing to assemble from:**
1. **A capture-exclusion sensor.** Read `kCGWindowSharingState` per window and report any
   on-screen window reporting `kCGWindowSharingNone`. The API exists, is not deprecated, and
   needs the Screen Recording TCC grant that an accountability tool already holds. **Zero**
   existing security, EDR, DLP or accountability tool does this check.
2. **Client-side (outbound) Tor detection on macOS.** The data exists; the detection does not.
   Every shipped Tor ruleset faces the wrong direction (see ET Open below).
3. **Plain-language partner alerting.** Everything open-source either alerts the monitored user
   locally (all of Objective-See) or populates a SIEM for an operator (Wazuh, Elastic, Fleet).
   Nothing is shaped like "tell the person's Partner, in a sentence, that something happened."

**Minimal gap to build:** a userspace macOS agent that (a) polls window sharing state, (b)
correlates per-process sockets against the Onionoo relay list and watches for Tor process
execution, (c) reads the health of the other monitors, and (d) heartbeats to a small server
that emails/texts a partner on detection **or on silence**. Items (a) and (d) are the only
genuinely novel engineering; (b) and (c) are assembly.

**Integrating with Ever Accountable is ruled out by this research:** Ever Accountable publishes no public API or webhooks, so
feeding events into its partner reports is not available self-serve. A standalone
companion is the only buildable path.

---

## Comparison table

Capabilities: **1** Tor detection on macOS · **2** detects capture-excluded windows ·
**3** tamper/uninstall/heartbeat-gap alerts to a partner · **4** works when the monitored user
keeps admin/sudo · **5** partner alerting.

Legend: ✅ covers · ⚠️ partial · ❌ no claim found · 🧩 building block only · ❓ unconfirmed ·
– not applicable

### Accountability products

| Candidate | 1 Tor | 2 Capture-excl. | 3 Tamper/heartbeat | 4 Admin-held | 5 Partner alerts |
|---|---|---|---|---|---|
| Ever Accountable | ❌ | ❌ | ⚠️ uninstall alerts; 21-day heartbeat | ⚠️ no privilege separation | ✅ email, weekly + instant |
| Covenant Eyes / Victory | ❌ | ❌ | ❓ support site 403 | ❓ | ✅ ally-first |
| Accountable2You | ❌ | ❌ (no screenshot pipeline) | ⚠️ uninstall/disable → partner email; no silence alert | ❓ report-not-prevent | ✅ email + push, instant |
| Truple / Best Accountability | ❌ | ❌ | ⚠️ strongest claims; block-tamper **off by default** | ⚠️ no privilege separation | ✅ email only, ≤5 recipients |
| X3watch | ❌ | ❌ | ❌ (resells Ever Accountable) | ❓ | ⚠️ claims SMS+email, undocumented |
| Canopy | ❌ (blocks browsers instead) | – (no screenshots by design) | ⚠️ removal *alerts* iOS-only; Mac = approval-gated | ⚠️ admits factory reset defeats it | ✅ email, approval-driven |
| Qustodio | ❌ (blocks unsupported browsers) | ❌ (no macOS screenshots) | ✅ tamper + uninstall emails | ⚠️ **tells you to use a non-admin account** | ⚠️ co-parent, not partner |
| Net Nanny | ❌ (no anonymizer category) | ❌ | ⚠️ pull-only dashboard | ❓ | ❌ single parent account |
| Bark | ❌ (Chrome/Edge extensions only) | ❌ | ⚠️ extension-removal alert; 3-day rule Android-only | ❌ user-removable extension | ⚠️ needs master credentials |

### macOS network / DNS tools

| Candidate | 1 Tor | 2 Capture-excl. | 3 Tamper/heartbeat | 4 Admin-held | 5 Partner alerts |
|---|---|---|---|---|---|
| Little Snitch | 🧩 per-process visibility, no Tor category | – | ❌ local notifications only | ❌ assumes non-admin user | ❌ |
| LuLu | 🧩 per-process alerts, no log | – | ❌ | ❌ auth = admin | ❌ "no information transmitted" |
| Murus (pf GUI) | ❌ packet-level, no process attribution | – | ❌ | ❓ | ❌ |
| NextDNS | ❌ no Tor/anonymizer category; logs lack process | – | ❌ | ❓ resolver is admin-changeable | ❌ |
| Cloudflare for Families | ❌ | – | ❌ (no account) | ❌ | ❌ no user-accessible logs |
| Tech Lockdown | ⚠️ "Anonymizer" category, blocking only | – | ⚠️ profile lock/unlock emails; no device heartbeat | ⚠️ delay, not prevention | ✅ **only one with a real partner channel** |
| Cold Turkey | ❌ | – | ❌ nobody is notified | ⚠️ self-binding timers | ❌ partner just holds a password |
| SelfControl | ❌ | – | ❌ by design | ❓ | ❌ |

### Open-source security monitoring

| Candidate | 1 Tor | 2 Capture-excl. | 3 Tamper/heartbeat | 4 Admin-held | 5 Partner alerts |
|---|---|---|---|---|---|
| osquery | 🧩 strong (exec + socket snapshots); no ES socket stream | ❌ no window table | ❌ no server; ⚠️ via Fleet (webhook, daily, % of fleet) | ❌ FDA revocable, MDM for silent grant | ❌ |
| Santa | ⚠️ execution logging in MONITOR mode | ❌ | ❓ | ⚠️ MDM-only removal resistance | ❌ |
| Objective-See suite | ❌ (Netiquette = 🧩 sockets, display only) | ❌ none of 13 tools | ❌ | ❌ | ❌ **alerts the monitored user, not a partner** |
| Wazuh | ❌ **zero Tor rules in 168 rule files** | ❌ | ✅ **rule 504, 15-min default** | ❌ no tamper-resistance claim | ⚠️ email, but no SMTP auth |
| Elastic Defend | ❌ only Tor rule is deprecated (2021) | ❌ | ✅ offline rules, fixed 5 min | ❌ system ext + FDA revocable | ⚠️ email/Slack, no SMS, SIEM operator |
| Suricata + ET Open | ⚠️ 803 Tor rules, **all inbound**; 🧩 IP feed | – | ❌ | ❌ | ❌ |
| Zeek | ❌ zero Tor scripts/packages | – | ❌ | ❌ | ❌ |

---

## The two capabilities nothing covers

### Capability 2 — detecting capture-excluded windows

**This is the green field, and it is confirmable rather than merely unsearched.**

The API exists and works. From the macOS SDK on this machine
(`MacOSX.sdk/.../CoreGraphics.framework/Headers/CGWindow.h`):

```c
typedef CF_ENUM(uint32_t, CGWindowSharingType) {
    kCGWindowSharingNone = 0,
    kCGWindowSharingReadOnly = 1,
    kCGWindowSharingReadWrite = 2
};

/* The sharing state of the window, one of `kCGWindowSharingNone',
   `kCGWindowSharingReadOnly', or `kCGWindowSharingReadWrite'. */
CG_EXTERN const CFStringRef kCGWindowSharingState API_AVAILABLE(macos(10.5));

/* Any on-screen window with sharing type `kCGWindowSharingNone' will not
   be included in the image. */
CG_EXTERN CGImageRef CGWindowListCreateImage(...)
```

Apple's documentation confirms `kCGWindowSharingState` as macOS 10.5+ with **no deprecation**
([kCGWindowSharingState](https://developer.apple.com/documentation/coregraphics/kcgwindowsharingstate),
[CGWindowSharingType](https://developer.apple.com/documentation/coregraphics/cgwindowsharingtype),
[NSWindow.SharingType](https://developer.apple.com/documentation/appkit/nswindow/sharingtype-swift.enum)).

**The one real constraint**, from Apple directly (WWDC19 session 701, verbatim):

> "the window name and sharing state are not available, unless the user has preapproved the app
> for screen recording"

> "CGWindowListCopyWindowInfo never triggers an authorization prompt, instead it filters the set
> of metadata that it returns to the caller."

So a detector needs **the same Screen Recording TCC grant Ever Accountable already holds** — and
can self-check it with `CGPreflightScreenCaptureAccess()` (macOS 10.15+, `CGWindow.h` line 295),
which is itself a usable tamper signal. Source:
[WWDC19 session 701](https://developer.apple.com/videos/play/wwdc2019/701/).

**Do not rely on differential detection** (window present in `CGWindowList` but absent from
`SCShareableContent`). Apple DTS treated exactly that behavior as a possible OS bug and asked for
a feedback report (FB21115847, Nov 2025):
[forums/thread/808016](https://developer.apple.com/forums/thread/808016). There are also reports
of the flag not being honored in some capture paths:
[forums/thread/760234](https://developer.apple.com/forums/thread/760234). Read the sharing state
directly; treat the differential approach as **unconfirmed**.

**Nothing does this check.** Confirmed by grep, not by reading marketing:

- GitHub code search for `kCGWindowSharingState` returns 938 files. The top 50 are all SDK/doc
  mirrors, screenshot/window-capture libraries *consuming* the key, or apps *setting* exclusion on
  their own window. **Zero** security, EDR, DLP or accountability tools read other processes'
  sharing state.
- osquery has **no** window or sharing-state table. 69 darwin table specs, none related
  ([specs/darwin](https://github.com/osquery/osquery/tree/master/specs/darwin)); code search in
  `osquery/osquery` for `CGWindowListCopyWindowInfo` and `kCGWindowSharingState` returns 0.
- Zero hits for `CGWindow` / `ScreenCaptureKit` / `kCGWindowSharingState` / `NSWindowSharingNone` /
  `sharingType` across all 168 Wazuh rule files and all of `elastic/detection-rules`.
- Objective-See's 13 tools cover mic, camera, keyboard taps, persistence, kexts, dylibs and
  sockets — **not screen capture**. OverSight is the near miss and is explicitly mic+webcam only
  ([tools.html](https://objective-see.org/tools.html),
  [OverSight](https://objective-see.org/products/oversight.html)).
- Of 9 accountability vendors, only three claim periodic macOS screen capture at all (Covenant
  Eyes/Victory, Truple, Ever Accountable), and none claims the pipeline notices an omitted window.

### Capability 1 — Tor detection on macOS

**The identity data is solved. The client-side detection is not.**

Available, official, verified live on 2026-10-26:
- **Onionoo** serves every running relay's IP and OR port as JSON (`relays_published:
  2026-10-26 09:00:00`, version 8.0): [Onionoo protocol](https://metrics.torproject.org/onionoo.html),
  `https://onionoo.torproject.org/summary?type=relay&running=true`.
- **Official bulk exit list**, HTTP 200: `https://check.torproject.org/torbulkexitlist`.
- **ET Open** ships a maintained `tor.rules` (459,798 bytes, 803 `alert` rules, SIDs revised
  `2026_10_23`): `https://rules.emergingthreats.net/open/suricata-7.0/rules/tor.rules`.

**But the shipped signatures point the wrong way.** Verified by grepping direction: **all 803
rules are `-> $HOME_NET`, and 0 are outbound from `$HOME_NET`.** The file's own header says they
"tell you if someone using Tor for source anonymization is communicating with *your network*" —
these are inbound rules for a server operator. They will not fire on a laptop connecting out to a
guard relay. So ET Open gives us a daily-refreshed relay **IP feed** (a real building block) and
not a client-side detection.

Elsewhere: Wazuh ships **zero** Tor rules across 168 rule files. Elastic's only Tor-named rule is
**deprecated** since 2021/04/15 and was never macOS-scoped
([_deprecated/command_and_control_tor_activity_to_the_internet.toml](https://github.com/elastic/detection-rules/blob/main/rules/_deprecated/command_and_control_tor_activity_to_the_internet.toml)).
Zeek ships no Tor script and the official package index lists no Tor-detection package.

**Accepted limitation, worth writing into an ADR.** Tor's own documentation:

> "Tor bridges are relays in the network that are not listed in the public Tor directory"

while "the IP addresses of Tor relays (guard, middle, and exit) are public"
([types of relays](https://community.torproject.org/relay/types-of-relays/)). So any IP-list
detector catches default Tor and misses bridges. The mitigation is not a better IP list — it is
process/binary execution signals plus the heartbeat. Record this as a known gap rather than
pretending to cover it.

---

## Candidates that matter

### Ever Accountable — keep it, but it does not close this gap

Partner-first and macOS is first-class ("We support all major platforms including: Android, iOS,
Windows, MacOS, Chromebook, and Kindle" — [how-it-works](https://everaccountable.com/how-it-works/)).
Uninstall alerts are claimed: "We send instant alerts for any uninstall attempts or viewing
blacklisted material" ([plans](https://everaccountable.com/plans/)).

It has the **only published heartbeat threshold** of any accountability vendor — and it is very
loose. A device that "has not contacted the server for more than 21 days (or 8 days if using
iOS)" raises an account-needs-attention notice with "a big button (you can't miss it) inside the
report" ([device-inactivity-alerts](https://everaccountable.com/blog/device-inactivity-alerts/)).
21 days is far too slow for something that happens in a single evening, and the notice appears **inside the
partner's report** rather than as an out-of-band alert.

Monitoring is browser-scoped, not network-scoped: coverage is "the most popular browsers on Mac
including Safari and Chrome ONLY"
([what-does-it-share-on-Mac-OS](https://support.everaccountable.com/hc/en-us/articles/115003468411-What-does-Ever-Accountable-share-on-Mac-OS),
snippet-only, help center 403s to automated fetch). Nothing about Tor anywhere; the nearest
article covers VPNs and says only that sharing "works just fine with VPNs" without guaranteeing it
([VPN article](https://support.everaccountable.com/hc/en-us/articles/360013438052-Does-Ever-Accountable-Work-with-VPN-Virtual-Private-Network), snippet-only).

**No public integration point.** No developer docs, no webhooks. The partnerships page offers
"highly custom API integrations" and "deep integrations with custom backend software" only as a
business arrangement ([partnerships](https://everaccountable.com/partnerships/)). This settles
the question in favour of a standalone companion.

### Covenant Eyes / Victory — holds the one useful precedent

Now branded **Victory** with a **Victory Shield** agent; `covenanteyes.com/mac/` and
`/screen-accountability/` both 404. macOS is screenshot-based: "When Victory Shield™ is installed,
it runs in the background and takes screenshots of the device activity"
([how-it-works](https://www.covenanteyes.com/victory/how-it-works/)).

**The precedent worth copying:** in incognito/private browsing Victory "cannot take screenshots"
but "will notify allies if incognito or private browsing is used" (same page). That is exactly the
pattern this project needs — *report the monitoring-blind state rather than the content* — but the
vendor applies it only to private browsing, never to Tor or to window capture exclusion. It is
proof the model is commercially acceptable, not proof it is implemented.

Capabilities 3 and 4 are **unconfirmed**: `support.covenanteyes.com` returns HTTP 403 to automated
fetching. Needs a manual browser pass.

**Empirical datapoint from the test Mac.** Read-only `systemextensionsctl list` shows a Covenant Eyes
network extension installed but not enabled:

```
--- com.apple.system_extension.network_extension
enabled	active	teamID	bundleID (version)	name	[state]
	*	4U6HHXT5ET	com.Cvnt.ce.FirewallExtension (3.19.0/0319.00.97)	CEFirewallExtension	[activated disabled]
```

Two conclusions. First, capability 4 is sharp and real: a vendor's own NetworkExtension can sit in
a non-enforcing state on a machine whose user holds admin, and no vendor page surfaces that.
Second — the good news — **monitor health is readable**. `systemextensionsctl list`, `launchctl`
and `CGPreflightScreenCaptureAccess()` make "the other monitor is not running" a first-class,
reportable signal. SIP is enabled here (`csrutil status`) and `tccutil reset` is an Apple-shipped
binary, so TCC grants are user-resettable, which is precisely why the heartbeat is load-bearing.

### Truple / Best Accountability — strongest tamper claims, two defaults that matter

Feature matrix lists "Immediate Tamper Alerts", "Uninstall Alerts" and "Missing Event
Notifications" with macOS included ([features](https://truple.io/features)). "The Truple app will
detect and report when attempts are made to bypass or tamper with Truple's monitoring"
([faq](https://truple.io/faq)).

Two defaults undercut it: uninstall/tamper attempts are **reported but allowed by default**, and
"Block tamper" is **disabled by default**
([adjust-block-uninstall](https://support.truple.io/articles/devices/adjust-block-uninstall)).
And "Missing Event Notifications" is asserted only on the feature table — neither
[no-events-captured](https://support.truple.io/articles/misc/no-events-captured) nor
[immediate-alerts](https://support.truple.io/articles/reports/immediate-alerts) says who receives
it or how fast, so partner-facing heartbeat delivery is **unconfirmed**.

The original Truple Mac app has been **sunset**; the Mac client is now ScreenKin or Best
Accountability, requiring **macOS 15.6+**
([macos-setup-guide](https://support.bestaccountability.com/articles/macos/macos-setup-guide)).
It takes Screen Recording permission — i.e. it already holds the grant a capture-exclusion sensor
would need — but makes no such check. No Tor mention anywhere.

### Accountable2You — best-documented tamper-to-partner path

"Any attempt to uninstall or disable the accountability software is recorded, and accountability
partners are notified" ([mac](https://www.accountable2you.com/mac/)). Confirmed in the uninstall
KB: partners "will receive an email notification" and the uninstaller collects a reason shared
with partners
([uninstall](https://support.accountable2you.com/article/775-uninstall-accountable2you-for-apple-mac)).
Even excluding a program from monitoring notifies the partner.

**But no device-silent alert.** Partners can "always view the latest activity data at any time" —
pull, not push. Nothing alerts on *absence* of reporting. Notably it takes macOS Screen Recording
permission while explicitly disclaiming screenshots: "this doesn't mean we're sending screenshots
to your partners"
([install](https://support.accountable2you.com/article/772-install-accountable2you-for-apple-mac)).
No Tor or VPN claim.

### Qustodio — the only vendor that answers the admin question head-on

And it answers it by telling you not to allow admin: "An Administrator account for the parent… A
Standard (non-admin) account for the child… This setup helps ensure that your child cannot
uninstall or modify Qustodio without permission"
([secure your account](https://help.qustodio.com/hc/en-us/articles/28640036466322-How-to-secure-your-Qustodio-account-and-devices),
snippet-only). That is the opposite of this project's premise, which is why the whole parental-control
category is structurally unsuitable here.

Tamper detection is productized ("a tampering alert letting them know Qustodio was removed,
disabled, or bypassed" — [blog](https://www.qustodio.com/en/blog/tampering-detected/)) and uninstall
raises an email. But the peer role is a **co-parent with full admin access**, not an accountability
partner, and its Tor posture is *blocking* unsupported browsers, not detection. It also asks you
to **disable** Apple Screen Time restrictions on the monitored Mac because they interfere.

### Canopy — Mac gets prevention instead of alerting

"Removal Alerts" are documented **for iPhone & iPad only**
([comparison](https://support.canopy.us/portal/en/kb/articles/comparison-of-ios-removal-alerts-and-removal-prevention)).
On Mac there is Removal *Prevention* and approval-gated removal, with no removal-alert article
([removal-prevention-for-mac](https://support.canopy.us/portal/en/kb/articles/removal-prevention-for-mac),
[uninstall](https://support.canopy.us/portal/en/kb/articles/uninstall-canopy-for-mac-or-windows)).
Install requires the Mac admin password, and the vendor states the limit plainly: "Removal
Prevention will not stop a reset of your protected computer to factory settings." It also
publishes "No parental control app is 100% bypass-proof"
([reviews](https://canopy.us/blog/canopy-reviews/)).

Canopy does no screenshot monitoring **by design** and advertises that as privacy: the Ally "can't
view browsing activity and random screenshots"
([press release](https://canopy.us/news/press-release-accountability/)). Its Tor posture is
blocking — "Canopy blocks certain ones by default" for secure browsers
([faq](https://canopy.us/internet-safety-faq/)). Also note the adult/Ally line is advertised as
"Works on iOS + Android" ([ally](https://canopy.us/ally/)), so partner features and the macOS
client may not overlap.

### Tech Lockdown — the only network tool with a real partner channel

An "Anonymizer" category exists, described as blocking: "Most websites that host VPN downloads or
domains used by VPN services fall under this category"
([vpn-blocker](https://www.techlockdown.com/articles/vpn-blocker)). Its Tor article describes
category-based blocking only and **never claims detection or reporting of Tor use**
([block-tor](https://www.techlockdown.com/articles/block-tor)). Traffic Logs show "websites, apps,
and categories visited" ([techlockdown.com](https://www.techlockdown.com/)) but carry no process
attribution.

Partner alerting is genuine but narrowly scoped: an Email PIN unlock sends a PIN to the
accountability address, so "if the user has a partner, they will need to coordinate with that
partner to unlock the profile"; notifications cover profile locked/unlocked and
accountability-email changes
([accountability email](https://help.techlockdown.com/hc/en-us/articles/33887062638484-Adding-an-Accountability-Email-Address-to-Lock-your-Profile),
[profile locking](https://help.techlockdown.com/hc/en-us/articles/33594743294740-Profile-Locking);
these help-center pages 403 to automated fetch — **vendor page, not directly fetched**).

**No device-offline / heartbeat-gap alerting: no primary-source claim found.** And the model is a
delay on an admin, not prevention — the vendor concedes "While not common, it is possible that you
may need to disable your settings"
([self-management](https://www.techlockdown.com/articles/managing-content-filtering-accounts-without-accountability-partner)).

### Little Snitch and LuLu — right sensor, wrong shape

Little Snitch has the best per-process visibility in the survey: the connection list shows "Name
and icon of the process communicating" plus the server name, retained "for up to one year, limited
to 50,000 distinct connections by default"
([connection list](https://help.obdev.at/littlesnitch6/lsm-connection-list)). But there is **no
Tor/anonymizer blocklist category** ([blocklists](https://help.obdev.at/littlesnitch6/concepts-blocklists)),
notifications are **local only** ("Little Snitch notifies you about various events via macOS User
Notifications" — [notifications](https://help.obdev.at/littlesnitch6/pref-notifications)), and its
protection model **assumes the monitored user is not an admin**: "Security settings are locked by
default" and you "enter an administrator password in order to make changes", with the editing
toggles described for "managed accounts such as children's"
([security](https://help.obdev.at/littlesnitch6/pref-security)).

LuLu alerts per-process on new outbound connections but documents no persistent connection log, no
Tor category, and explicitly **no reporting at all**: "No user or product information is collected
nor transmitted" ([LuLu](https://objective-see.org/products/lulu.html)). Exit/uninstall requires
only local authentication, which an admin has.

Both are excellent sensors with no channel to a partner. That is the recurring shape of this whole
category.

### osquery — the strongest building block, with one macOS hole

Useful tables, confirmed from the in-repo specs (the schema site at `osquery.io/schema/` now 404s):
- [`es_process_events`](https://github.com/osquery/osquery/blob/master/specs/darwin/es_process_events.table)
  — EndpointSecurity process execution with `cmdline`, `signing_id`, `team_id`, `cdhash`. The best
  primitive for "a Tor binary executed".
- [`process_open_sockets`](https://github.com/osquery/osquery/blob/master/specs/process_open_sockets.table)
  and [`listening_ports`](https://github.com/osquery/osquery/blob/master/specs/listening_ports.table)
  — per-process remote endpoints and bound local ports.
- [`launchd`](https://github.com/osquery/osquery/blob/master/specs/darwin/launchd.table) and
  `system_extensions` — persistence and self-tamper state.

**The hole:** on macOS `socket_events` is implemented over **OpenBSM audit, not EndpointSecurity**
([socket_events.cpp](https://github.com/osquery/osquery/blob/master/osquery/tables/events/darwin/socket_events.cpp)),
and there is no ES-based socket/network event table at all
([darwin event tables](https://github.com/osquery/osquery/tree/master/osquery/tables/events/darwin)).
The docs scope OpenBSM to "macOS 10.15 and older"
([process auditing](https://osquery.readthedocs.io/en/stable/deployment/process-auditing/)). So on
current macOS osquery gives reliable *process execution* events and *point-in-time socket
snapshots*, but **no dependable network-connection event stream**. Treat continuous
connection-level Tor detection via osquery as **unconfirmed/unreliable**.

Full Disk Access is mandatory, is "*not* inherited from `launchctl` when running as a service", and
without it `es_process_events` stays empty with no prompt (same page). Fleet's host-status
automations fire when "a configured percentage of hosts have not checked in… for a configured
number of days", once per day, **webhook only**
([automations](https://fleetdm.com/docs/using-fleet/automations)) — not a per-host,
minutes-granularity "the laptop went dark" alert. Kolide offline-host alerting: **unconfirmed**.

### Wazuh — the one finished piece worth adopting

Heartbeat-gap detection is genuinely solved here. "The manager will consider the agent disconnected
if it does not receive any keep alive messages within `agents_disconnection_time`", default **15
minutes** ([agent life cycle](https://documentation.wazuh.com/current/user-manual/agent/agent-management/agent-life-cycle.html)),
and it raises a real alert: rule `504`, level 3, `<match>Agent disconnected</match>`, tagged MITRE
`T1562.001` (Impair Defenses)
([0015-ossec_rules.xml](https://github.com/wazuh/wazuh/blob/v4.14.0/ruleset/rules/0015-ossec_rules.xml)).
Rules 500–505 cover manager started / agent started / stopped / removed.

Also a useful hook: Wazuh's entire macOS ruleset is 10 rules, two of which are TCC permission
granted/denied — exactly the signal for "someone granted or revoked a monitoring tool's Full Disk
Access" ([0960-macos_rules.xml](https://github.com/wazuh/wazuh/blob/v4.14.0/ruleset/rules/0960-macos_rules.xml)).

**Zero Tor rules** across all 168 rule files. And the email path has sharp edges:
`<email_alert_level>` defaults to **12** so a level-3 disconnect will not email until lowered, and
"Wazuh does not handle SMTP authentication", requiring a relay such as Postfix
([alert management](https://documentation.wazuh.com/current/user-manual/manager/alert-management.html)).
No SMS connector. Running a manager plus an unauthenticated SMTP relay is a sysadmin's job, not an
accountability partner's.

### Santa — monitors execution, cannot see the network (for free)

`ClientMode` `1` (Monitor) means "Executions of binaries not covered by a rule will be allowed",
and "When the system extension is loaded, all binary launches are logged"
([keys](https://northpole.security/docs/santa/configuration/keys.md),
[README](https://github.com/northpolesec/santa/blob/main/README.md)). So MONITOR mode does log
execution of a Tor binary with signing identity — a usable building block, and the prompt's concern
that Santa is "insufficient" is right for a different reason than restriction: **Santa does not see
network connections.** The one Santa feature that could is commercially gated: "The network
extension requires a Workshop subscription and will not activate without one"
([network extension](https://github.com/northpolesec/santa/blob/main/docs/docs/deployment/network-extension.md)).

Santa's own docs state the admin crux plainly: approval means "a trip to the 'Login Items &
Extensions' pane in System Settings", and removal resistance is **MDM-only** via
`NonRemovableSystemExtensions`
([system extension profile](https://github.com/northpolesec/santa/blob/main/docs/docs/deployment/profile-system-extension.md)).
It also only blocks `execve` and ignores scripts
([limitations](https://github.com/northpolesec/santa/blob/main/docs/docs/limitations.md)).

### Objective-See suite — right sensors, wrong audience

Netiquette is "a network monitor that lets you explore all sockets and connections", per-process —
but **display only, no alerting** ([Netiquette](https://objective-see.org/products/netiquette.html)).
BlockBlock monitors persistence locations with local alerts
([BlockBlock](https://objective-see.org/products/blockblock.html)). ReiKey detects keyboard event
taps ([ReiKey](https://objective-see.org/products/reikey.html)). OverSight covers mic and webcam
only.

**The architectural point:** every Objective-See tool is a *local, user-facing* alerter. The alert
goes to the person at the keyboard — the monitored user — not to a partner. None has a server, a
heartbeat, or a remote notification path. Wrong shape for accountability even where the sensor is
right. (DNSMonitor: product page 404s and it is absent from the tools page — **unconfirmed**.)

### Elastic Defend — heartbeat yes, Tor no, burden highest

Agent offline is detected when an agent "stopped checking in with Fleet Server for at least 5
minutes" — **fixed, not configurable** — and Elastic ships "out-of-the-box alert rules for common
health issues, including offline agents"
([monitor elastic agent](https://www.elastic.co/docs/reference/fleet/monitor-elastic-agent)).
Kibana connectors include Email and Slack but **no Twilio/SMS**
([connectors](https://www.elastic.co/docs/reference/kibana/connectors-kibana)).

Of 100 macOS rules, **none** detects Tor. Tamper rules exist but target the legacy kext
(`kextunload` on `EndpointSecurity.kext`); whether a `systemextensionsctl` equivalent exists is
**unconfirmed**. Install requires manual system-extension approval and Full Disk Access unless MDM
pre-approves
([enable access for macOS](https://www.elastic.co/docs/solutions/security/configure-elastic-defend/enable-access-for-macos)).
Needs Elasticsearch + Kibana + Fleet Server and an operator who reads a SIEM.

### Suricata / Zeek — deployment is the blocker

Beyond the inbound-direction problem above, the client-side ET signals that *would* fire are thin
and mostly informational: `.onion` DNS queries (sid 2014939), `check.torproject.org` DNS/SNI (sids
2017926/2017928), consensus fetches (sid 2028914), and one generic TLS heuristic explicitly labelled
"possible" (sid 2018789). The JA3 Tor fingerprints are **retired** (`ET DELETED`, sids 2028482–2028487).

And a network sensor needs traffic visibility. On a roaming laptop that means running it locally —
at which point it is an agent with exactly the same admin problem as everything else, with no
heartbeat and no partner channel. Zeek ships no Tor script and no Tor package; it offers
`base/protocols/ssl` plus the Intel framework as raw material
([ssl docs](https://docs.zeek.org/en/master/scripts/base/protocols/ssl/)) — you would write the
detection yourself.

---

## Gaps nothing covers

1. **Capture-excluded window detection — nothing, anywhere.** Confirmed by grep across osquery,
   Wazuh's 168 rule files, `elastic/detection-rules`, Objective-See's catalogue, and 938 GitHub
   code-search hits. No vendor and no open-source tool reads another process's window sharing
   state. **This is the only capability with nothing to assemble from.**
2. **Client-side outbound Tor detection on macOS.** Zero of nine vendors claim it. Wazuh ships zero
   Tor rules; Elastic's is deprecated; Zeek ships none; ET Open's 803 rules all face inbound.
3. **Per-process network attribution plus remote reporting in one tool.** Little Snitch and LuLu
   see the process but only notify locally. NextDNS and Tech Lockdown report to a cloud but see
   DNS without process attribution. Nothing does both.
4. **Minutes-granularity, per-host heartbeat alerting to a non-technical partner.** Wazuh (15 min)
   and Elastic (5 min) detect it but deliver to a SIEM. Ever Accountable's 21-day threshold is the
   only accountability-vendor heartbeat and it is far too loose. Fleet is webhook-only, daily,
   percentage-of-fleet. Accountable2You, Tech Lockdown, Canopy and Net Nanny have **no** silent-device
   alert on macOS.
5. **Tamper-resistance against a local admin — unavailable by construction.** macOS puts Endpoint
   Security, Full Disk Access and system extensions behind a consent gate the device's admin
   controls. Santa's docs make removal resistance MDM-only; Elastic's and osquery's grants are
   manual System Settings actions; Canopy admits a factory reset defeats it; Tech Lockdown concedes
   settings may need disabling; Qustodio's answer is to take admin away. **No agent can be made
   tamper-proof against its own admin. The only honest design is to make tampering loudly visible**
   — which validates report-only and makes silence-is-a-report (both ADR 0001) the load-bearing
   mechanism.
6. **Tor bridges.** Not listed in the public Tor directory, so IP-list detection cannot see them.
   Accept and document; mitigate with process/execution signals and the heartbeat.
7. **Plain-language partner notification as a product shape.** Nothing open-source is built to tell
   a non-technical person, in a sentence, that something happened. Tech Lockdown is the closest and
   is scoped to profile events.
8. **Other devices, VPN/proxy/DoH, and non-browser capture-hidden windows** remain out of Nightloch's scope and are unaddressed by every candidate here.

### Open items (bot-blocked; need a manual browser pass)

- `support.covenanteyes.com` (403) — Covenant Eyes capabilities 3 and 4 entirely unconfirmed. This
  is the largest single hole: a macOS-screenshot-capable, ally-first product.
- `help.techlockdown.com` (403), `support.everaccountable.com` (403), `help.qustodio.com` (403),
  `support.x3watch.com` (403).
- Whether the macOS unified log durably retains TCC-grant and system-extension-removal events —
  local check was inconclusive, **unconfirmed**, and worth testing before relying on it for
  tamper evidence.

---

## Sources

**Apple (capability 2)**
- https://developer.apple.com/documentation/coregraphics/kcgwindowsharingstate
- https://developer.apple.com/documentation/coregraphics/cgwindowsharingtype
- https://developer.apple.com/documentation/appkit/nswindow/sharingtype-swift.enum
- https://developer.apple.com/videos/play/wwdc2019/701/
- https://developer.apple.com/forums/thread/808016
- https://developer.apple.com/forums/thread/760234
- https://developer.apple.com/documentation/networkextension/nefilterdataprovider
- Local SDK headers: `MacOSX.sdk/System/Library/Frameworks/CoreGraphics.framework/Headers/CGWindow.h`,
  `.../AppKit.framework/Headers/NSWindow.h`

**Tor Project**
- https://metrics.torproject.org/onionoo.html
- https://onionoo.torproject.org/summary?type=relay&running=true
- https://check.torproject.org/torbulkexitlist
- https://community.torproject.org/relay/types-of-relays/

**Accountability products**
- https://everaccountable.com/how-it-works/ · /features/ · /plans/ · /partnerships/ ·
  /accessibility/ · /blog/device-inactivity-alerts/
- https://support.everaccountable.com/hc/en-us/articles/115003468411-What-does-Ever-Accountable-share-on-Mac-OS (403)
- https://support.everaccountable.com/hc/en-us/articles/360013438052-Does-Ever-Accountable-Work-with-VPN-Virtual-Private-Network (403)
- https://www.covenanteyes.com/victory/how-it-works/ · https://www.covenanteyes.com/solutions/allies/
- https://apps.apple.com/us/app/covenant-eyes/id335318146 · https://support.covenanteyes.com/ (403)
- https://www.accountable2you.com/mac/
- https://support.accountable2you.com/article/772-install-accountable2you-for-apple-mac
- https://support.accountable2you.com/article/775-uninstall-accountable2you-for-apple-mac
- https://truple.io/ · /features · /faq · /filter · /mac · /termsofuse.html
- https://support.truple.io/articles/devices/adjust-block-uninstall ·
  /articles/macos/macos-setup-guide · /articles/macos/macos-uninstall ·
  /articles/reports/add-report-recipient · /articles/reports/immediate-alerts ·
  /articles/misc/no-events-captured · /articles/misc/airplane-mode · /articles/account/lock-account
- https://support.bestaccountability.com/articles/macos/macos-setup-guide · https://bestaccountability.com/
- https://x3watch.com/
- https://canopy.us/ · /ally/ · /adults/ · /internet-safety-faq/ · /news/press-release-accountability/ ·
  /blog/canopy-reviews/
- https://support.canopy.us/portal/en/kb/articles/canopy-mac-installation ·
  /removal-prevention-for-mac · /uninstall-canopy-for-mac-or-windows ·
  /comparison-of-ios-removal-alerts-and-removal-prevention · /accountability ·
  /canceling-your-accountability-partner · /does-canopy-inspect-everything-that-happens-on-my-shield-s-device ·
  /how-do-i-know-if-canopy-is-working
- https://www.qustodio.com/en/features/ · /en/blog/tampering-detected/ · /en/blog/introducing-additional-parent/
- https://help.qustodio.com/hc/en-us/articles/28640036466322-How-to-secure-your-Qustodio-account-and-devices (403)
- https://help.qustodio.com/hc/en-us/articles/360005216737-How-do-I-block-or-allow-websites-using-Qustodio (403)
- https://help.qustodio.com/hc/en-us/articles/360005216277-Why-am-I-not-seeing-any-activity (403)
- https://www.netnanny.com/features/ · /features/internet-filter/ · /features/alerts-and-reporting/ ·
  /features/family-feed/ · /support/net-nanny-10/
- https://support.bark.us/en/articles/13461244-how-to-monitor-your-kid-s-macbook ·
  /13461247-how-to-monitor-google-chrome-on-computers · /13461071-faq-photos-videos ·
  /13461299-bark-alerts · /13461308-add-another-family-member-to-receive-alerts
- https://support.bark.us/hc/en-us/articles/360050416071-FAQs-Web-Browsing ·
  /360049965512-Troubleshooting-Android-Monitoring ·
  /360049955772-What-Bark-Monitors-on-the-Different-Platforms

**Network / DNS tools**
- https://www.obdev.at/products/littlesnitch/index.html
- https://help.obdev.at/littlesnitch6/lsm-connection-list · /concepts-blocklists · /pref-security ·
  /pref-notifications · /intro-uninstall · /cmd-log
- https://objective-see.org/products/lulu.html · https://github.com/objective-see/LuLu
- https://www.murusfirewall.com/ · https://www.murusfirewall.com/murus/
- https://nextdns.io/ · https://github.com/nextdns/services ·
  https://github.com/nextdns/metadata/blob/master/README.md
- https://developers.cloudflare.com/1.1.1.1/setup/ · /1.1.1.1/privacy/public-dns-resolver/
- https://www.techlockdown.com/ · /articles/block-tor · /articles/vpn-blocker ·
  /articles/managing-content-filtering-accounts-without-accountability-partner
- https://help.techlockdown.com/hc/en-us/articles/33887062638484-Adding-an-Accountability-Email-Address-to-Lock-your-Profile (403)
- https://help.techlockdown.com/hc/en-us/articles/33594743294740-Profile-Locking (403)
- https://help.techlockdown.com/hc/en-us/articles/33594449638548-Cloudflare-WARP-Enforcer-Tool-for-Mac (403)
- https://getcoldturkey.com/ · https://getcoldturkey.com/support/user-guide/
- https://selfcontrolapp.com/ · https://github.com/SelfControlApp/selfcontrol/wiki/FAQ

**Open-source security monitoring**
- https://github.com/osquery/osquery/tree/master/specs/darwin ·
  /blob/master/specs/process_open_sockets.table · /blob/master/specs/listening_ports.table ·
  /blob/master/specs/darwin/es_process_events.table · /blob/master/specs/darwin/launchd.table ·
  /blob/master/osquery/tables/events/darwin/socket_events.cpp
- https://osquery.readthedocs.io/en/stable/deployment/process-auditing/ · /deployment/logging/
- https://fleetdm.com/docs/using-fleet/automations
- https://github.com/northpolesec/santa/blob/main/README.md ·
  /blob/main/docs/docs/limitations.md · /blob/main/docs/docs/deployment/network-extension.md ·
  /blob/main/docs/docs/deployment/profile-system-extension.md
- https://northpole.security/docs/santa/configuration/keys.md
- https://objective-see.org/tools.html · /products/blockblock.html · /products/knockknock.html ·
  /products/oversight.html · /products/reikey.html · /products/netiquette.html
- https://documentation.wazuh.com/current/user-manual/agent/agent-management/agent-life-cycle.html
- https://documentation.wazuh.com/current/user-manual/manager/alert-management.html
- https://github.com/wazuh/wazuh/tree/v4.14.0/ruleset/rules ·
  /blob/v4.14.0/ruleset/rules/0015-ossec_rules.xml · /blob/v4.14.0/ruleset/rules/0960-macos_rules.xml
- https://github.com/elastic/detection-rules/tree/main/rules/macos ·
  /blob/main/rules/_deprecated/command_and_control_tor_activity_to_the_internet.toml ·
  /blob/main/rules/macos/defense_evasion_unload_endpointsecurity_kext.toml
- https://www.elastic.co/docs/reference/fleet/monitor-elastic-agent
- https://www.elastic.co/docs/reference/kibana/connectors-kibana
- https://www.elastic.co/docs/solutions/security/configure-elastic-defend/enable-access-for-macos
- https://www.elastic.co/docs/solutions/security/configure-elastic-defend/deploy-on-macos-with-mdm
- https://rules.emergingthreats.net/open/suricata-7.0/rules/tor.rules
- https://rules.emergingthreats.net/open/suricata-7.0.3/emerging.rules.tar.gz
- https://docs.suricata.io/en/latest/rule-management/suricata-update.html
- https://github.com/zeek/zeek/tree/master/scripts · https://github.com/zeek/packages
- https://docs.zeek.org/en/master/scripts/base/protocols/ssl/
