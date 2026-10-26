# Grilling: initial, Nightloch (Tor accountability for the Mac)

Issue: none yet (seeded from `docs/grilling/initial/prompt.md`)
Research: [existing-solutions.md](../../research/existing-solutions.md), plus the results below

## Round 1 (answered)

**Q1.1 - What evasion counts.** The prompt describes one path: an agent builds a browser that is capture-blocked and runs Tor. The same chain has other versions, such as a VPN or SOCKS proxy instead of Tor, DoH to get around TechLockdown, a capture-blocked window that isn't a browser, a second device, or a phone hotspot. The scope decides which signals we build and which gaps we accept and write down. The options:
- (a) Tor only, as the repo name says.
- (b) Evasion of the Mac's monitoring: Tor, capture-blocked windows, and tampering with the monitors (EverAccountable, TechLockdown, this tool). VPN/proxy/DoH are reported only when they're cheap to add. Other devices are out of scope and written down as a known gap.
- (c) Anything that hides activity from monitors, on any device.

*Recommended:* (b). The prompt's chain only works when both halves are present: the browser has to be hidden from EverAccountable's screenshots, and its traffic has to be hidden from TechLockdown. Catching either half breaks the chain. Tamper detection has to be in scope because the person keeps sudo. Other devices need a different tool.

*Monitored User (chat, 2026-10-26):* Detecting unscreenshottable content matters too. Alerts on Netflix and similar services are fine, because streaming services aren't needed. This puts **Capture-Hidden Content** in scope in any version of (b) or (c), including copy-protected video, not only windows that opt out of capture. The Tor/VPN/tamper parts of Q1.1 are still yours to decide.

*Answer:* agree

**Q1.2 - Report, don't block.** The person keeps sudo, so anything that blocks can be removed. I propose the tool never blocks or kills anything. It only observes and reports, and it is built so that removing it can't be done quietly. Do you agree that the tool is report-only?
- (a) Report-only. Detections and tampering become reports to partners.
- (b) Report, and also block where possible, such as killing a Tor process.

*Recommended:* (a). Blocking gives a person with sudo a puzzle to solve, and once it's solved the tool feels beaten. Reporting puts the cost on the relationship, where it belongs, and it's the same model EverAccountable already uses.

*Answer:* agree

**Q1.3 - Silence is a report.** With sudo, the person can stop the agent, delete it, or cut its network access. No local fix prevents that. Instead, the server expects a **Heartbeat** from the agent on a fixed interval. When heartbeats stop, the partners get the same alert as a detection. Should a missed heartbeat be treated as an alert-level event in its own right?
- (a) Yes. A heartbeat gap longer than N minutes while the laptop is awake alerts the partners. Sleep and shutdown are reported as such, so they don't count as gaps.
- (b) No. Gaps only appear in the periodic report.

*Recommended:* (a). This is the only defense that holds up against sudo. Telling sleep apart from tampering (the agent records sleep/wake and shutdown events, and the server checks for them) is a later question.

*Answer:* agree

**Q1.4 - Companion, not a replacement.** How should this relate to EverAccountable?
- (a) A standalone companion: our own agent and our own server, reporting to the same partners by email/SMS. EverAccountable stays installed and does what it does.
- (b) Feed events into EverAccountable's partner reports (needs an integration, which research is checking).
- (c) Replace EverAccountable altogether.

*Recommended:* (a), unless research turns up a real integration point. Then (b) becomes worth asking about in Round 2.

*Checked:* EverAccountable has no public API or webhooks. Its partnerships page offers "highly custom API integrations" only as a business arrangement, so (b) isn't available self-serve. No existing product covers (c)'s job either (see Research results). Replacing a working screenshot tool is a much bigger project than closing this gap.

*Answer:* agree

**Q1.5 - Who it's for.** This shapes onboarding, multi-tenancy, and how much polish it needs.
- (a) The Monitored User's own Mac and their Partners only. Single user, self-hosted.
- (b) A product other people in recovery could install.

*Recommended:* (a) for now, without closing off (b). Ship the personal tool first and generalize only if it proves itself.

*Answer:* agree

**Q1.6 - How partners hear about it.** Proposed terms: an **Alert** goes out right away for a high-confidence event (Tor detected, capture-blocked window, monitor tampering, heartbeat gap). A **Report** is a periodic digest that includes the quiet periods, since a clean report is also evidence. The options:
- (a) Alerts by SMS/email right away, plus a weekly Report.
- (b) Reports only (daily or weekly).
- (c) Alerts only.

*Recommended:* (a). A regression happens in a single evening, so a weekly digest arrives too late for a check-in. The weekly Report keeps partners engaged when nothing is going wrong.

*Answer:* agree, though start with just email by Resend, which I already have an account with

**Q1.7 - What partners see.** Tor and capture-blocked windows hide the content by design, so an alert can only name the fact: "Tor connection from process X at 23:14". Should alerts carry facts about the event only (what, when, which process), with no attempt to capture content?
- (a) Event facts only.
- (b) Also take a screenshot when the alert fires, which is useless against a capture-blocked window but useful otherwise.

*Recommended:* (a). EverAccountable already handles screenshots. Duplicating them adds sensitive data to a server we have to secure, and it adds nothing against the threats this tool exists for.

*Answer:* agree

**Q1.8 - Write the rationale down as an ADR.** Q1.2 and Q1.3 together set the core design: report-only, with silence treated as a report. A later reader (or a future you) will ask "why doesn't it just block Tor?" Should that be ADR 0001 once you've answered them?

*Recommended:* Yes. Blocking is hard to reverse, it would surprise a reader without the context, and it was a real trade-off.

*Answer:* agree

*Checked:* Written as [ADR 0001](../../adr/0001-report-only-silence-is-a-report.md). Heartbeat, Heartbeat Gap, Alert, Report, Partner, Monitor, and Monitored User are now in `GLOSSARY.md`.

## Round 2 (answered)

**Q2.1 - Who can silence the server.** Q1.2/Q1.3 assume the server is out of the Monitored User's reach. But under Q1.5 you self-host it, and under Q1.6 it sends through your Resend account. Someone who holds the server and the Resend key can mute Alerts without the agent ever going quiet: they could change the recipient, pause the job, or revoke the key. Holding the server is the same problem as holding sudo, one level up. The options:
- (a) **A watchdog the Partner owns.** The agent sends a second, content-free ping to a dead-man's-switch service in a **Partner's** account, such as Healthchecks.io (free), which emails the Partner when pings stop. Your server sends the detailed Alerts, and the watchdog catches the case where your server, or Resend, has been silenced.
- (b) **Changes to the server are Alerts too.** Changing a recipient, changing the alert config, or rotating the Resend key emails the Partners with the old and new values. That makes changes visible, but it doesn't help if the server process is simply stopped.
- (c) Both (a) and (b).
- (d) Accept it. You control the server, so the server is trusted.

*Recommended:* (c). (a) is the only piece that survives you turning off your own server, and it costs nothing to run. (b) covers quiet reconfiguration, which (a) can't see.

*Answer:* agree, and Healthchecks.io looks like a good simple candidate here for the partner to setup - I'm imagining a somewhat but not super technical support partner.

**Q2.2 - Build the server or reuse Wazuh/Elastic.** Research found heartbeat-gap detection already built into Wazuh (rule 504) and Elastic, but both are full SIEM stacks aimed at an operator, not at a Partner reading an email. The options:
- (a) A small custom service: receive Heartbeats and events, detect Heartbeat Gaps, send Alerts and the weekly Report through Resend.
- (b) Wazuh as the backend, plus a translator that turns its alerts into Partner emails.

*Recommended:* (a). The gap check is a few dozen lines. Wazuh means running an indexer and manager, and we'd still have to write the part that matters (plain-language emails). With Q2.1 (a), the watchdog that has to be reliable isn't ours anyway.

*Answer:* agree

**Q2.3 - Where the server runs.** This only matters if Q2.2 is (a). It needs to receive HTTPS from the Mac and run a timer for gap checks and the weekly Report. The options:
- (a) A VPS or host you already run (say which).
- (b) Cloudflare Workers + Cron Triggers + D1 (serverless, free tier, nothing to patch).
- (c) Fly.io / Render / similar small container host.

*Recommended:* (a) if you have a host you already keep patched, otherwise (b). This choice doesn't affect safety if Q2.1 (a) is in place, so pick the one that's cheapest for you to keep running.

*Checked:* the maintainer's existing VPS (read-only look, 2026-10-26):
- Ubuntu 24.04 with plenty of CPU and RAM, but the disk is mostly full and a system restart is pending.
- It already runs dozens of services in the same shape this needs: a systemd unit, a reverse proxy with Let's Encrypt, and Postgres. Resend secrets are kept in encrypted files and injected at start.
- One existing service is close to a template: a small Python app that sends through Resend.
- The host is managed with Ansible/Terraform.
- Prometheus and Alertmanager are already running. They aren't needed, because the Partner's Watchdog covers the server being down.

*Answer:* agree - I'm curious about b for learning as I haven't set something up in that way before, but I'm also weighting for a the familiarity and potential speed to deploy - with a Digital Ocean virtual machine of mine. However, developing with agents would probably decrease the friction to setup the new system b, and perhaps learning a new system would also motivate me to work on this because of the learning piece.

**Q2.4 - Heartbeat timing, and sleep vs tampering.** A closed lid and a killed agent both stop Heartbeats. The options:
- (a) Heartbeat **every 60 s**. A **Heartbeat Gap** is more than **10 min** without a Heartbeat and without a prior "going to sleep" or "shutting down" notice. After wake or boot, the agent sends the Mac's own power log (`pmset -g log` sleep/wake/boot times) for the gap, and a gap the log doesn't explain is an Alert.
- (b) Same, but no notice-and-log check: any gap over N minutes alerts, and the Partners sort out the false positives.
- (c) Longer interval/threshold (e.g. 5 min / 30 min).

*Recommended:* (a). Without (a)'s check, every lid close becomes an Alert and Partners learn to ignore them, which is the failure ADR 0001 names. The power log is written by the OS, so editing it to hide a gap would be its own tampering, and even then the gap would still be there.

*Answer:* agree

**Q2.5 - Which Monitors the Heartbeat reports on.** Under Q1.1 (b), tampering with Monitors is in scope. Each Heartbeat can carry the state of each Monitor, and a change for the worse becomes an Alert. Proposed list:
- EverAccountable: process running, Screen Recording permission held.
- TechLockdown: running, and the system DNS/profile still points at it.
- This tool: its own Screen Recording permission (`CGPreflightScreenCaptureAccess`), network observation active, SIP enabled (`csrutil status`).
- Covenant Eyes: its firewall extension's state. **It currently reads `[activated disabled]` on the test Mac.**

*Recommended:* Yes to the whole list. That raises a question only you can answer: is Covenant Eyes meant to be active? If so, it should be fixed before the tool goes live, or the first Heartbeat will Alert. If it's retired, uninstall it and drop it from the list.

*Answer:* yes, except leave out TechLockdown and Covenant Eyes, as EverAccountable is really the system relied on - and to simplify for the first functional MVP. Covenant Eyes is being retired in favor of EverAccountable.

**Q2.6 - How strongly each Capture-Hidden Content signal alerts.** There are two signals of very different precision. A window flagged `kCGWindowSharingNone` is specific: an app chose to hide itself. A black region while audio plays catches copy-protected video, which also means Netflix, plus some dark UIs and screensavers. You've said streaming alerts are fine. The options:
- (a) Both are **Alerts**, labeled differently: "App X hid its window from screen capture" vs "App X played protected video that screen capture couldn't see".
- (b) The window flag is an Alert, and the black-region signal goes only in the Report.
- (c) Ship the window flag first and add black-region detection later.

*Recommended:* (a) with (c)'s ordering. You don't need streaming, so it isn't noise. A false positive from a dark window is the price, and we'll tune it once we see real data. The window flag is cheap and precise, so build it first. Pixel analysis happens on the Mac, and the frames are thrown away, so this doesn't contradict Q1.7.

*Answer:* agree

**Q2.7 - How Tor connections are seen.** Tor keeps a long-lived connection to its guard relay, so sampling open connections (as root, every few seconds, matched against the Onionoo relay list) will catch it without an Apple entitlement. A NetworkExtension content filter sees every flow but needs a Developer ID–signed system extension, which means a paid Apple Developer Program membership. The options:
- (a) Start with root sampling (`lsof`/`nettop`-style) against the relay list, plus a `tor`/Arti process check. Move to a content filter later if sampling misses things.
- (b) Build the content filter from the start.

*Recommended:* (a). It's a much smaller first build and works without Apple's signing setup, and guard connections last long enough to be sampled. Bridged Tor (obfs4, webtunnel, Snowflake) isn't caught either way. That's a declared blind spot (see Q2.9).

*Answer:* agree

**Q2.8 - Who gets what.** The options:
- (a) Every Partner gets every Alert and the weekly Report, and you're copied on all of them.
- (b) As (a), without copying you.
- (c) Per-Partner settings.

*Recommended:* (a). Copying you means nothing is said about you that you can't see, so there's no secret channel to resent. Per-Partner settings can wait until there's more than one Partner with different needs. How many Partners are there now, and is email enough for all of them to start with (per your Q1.6 answer)?

*Answer:* agree

**Q2.9 - Say what it can't see.** Some known blind spots will remain: bridged Tor, other devices (phone, hotspot, another computer), and VPN/DoH if they're not built. Should every weekly Report end with a short, fixed "What this can't see" list, so a clean Report is never read as proof?

*Recommended:* Yes. It costs nothing, it keeps the Partners' trust properly sized, and it matches the research's advice not to report "no Tor detected" as if it were proof. If you agree, **Blind Spot** goes into the glossary.

*Answer:* agree

## Round 3 (answered)

**Q3.1 - VPS or Workers.** You answered both ways on Q2.3, so here's the decision with the VPS facts above (under Q2.3). The Watchdog makes the server's reliability non-critical, so this is about speed against learning. The options:
- (a) **VPS first.** Copy the existing mail-sending service's shape: a systemd service, a reverse-proxy vhost, encrypted secrets for Resend, and SQLite or the existing Postgres. Nearly every piece already exists, and an agent can follow the pattern on the first try.
- (b) **Workers from the start** (Workers + Cron Triggers + D1 + Resend's HTTP API). It's new to you, and the learning may help motivation.
- (c) VPS for the MVP, then port to Workers as a deliberate learning project once Alerts are flowing.

*Recommended:* (c). Every week before Alerts flow is a week without the protection, and the VPS makes the MVP an afternoon's work. The server is small (receive, compare against the clock, send email), so the port is a contained, well-scoped learning project, and you'll learn Workers against a working reference. Note the pending reboot and the nearly full disk on the VPS, though neither blocks this.

*Answer:* b

*Checked:* the maintainer's domains already use Cloudflare DNS, so a Worker can live on a subdomain. Wrangler has been used before through `npx`. Resend already sends from one of those domains, so that sending domain is already verified.

**Q3.2 - How determined an evader we design for.** Any secret on the Mac is a secret you hold: the Watchdog's ping URL, the server's heartbeat key. With sudo, a cron job elsewhere could keep pinging both while the Mac is doing something else. No design closes that, because you can always forge what you can read. The options:
- (a) **Build for tamper-evidence against impulse, not against forgery.** Every evasion has to be a deliberate, multi-step act: forging pings means building and running a fake agent somewhere. We accept that a premeditated forgery isn't detectable, and we write this down (ADR 0002 and a Blind Spot). Cheap tripwires make forgery more awkward: the Watchdog's event log shows each ping's source IP, so the Partner's setup guide says to glance at it now and then, and Heartbeats carry the Mac's hardware serial and uptime.
- (b) Aim higher, e.g. Apple's App Attest/DeviceCheck or a hardware-backed key in the Secure Enclave, so heartbeats prove they come from this Mac. This is much more work, and a root user can still drive the real agent with fake data.

*Recommended:* (a). The scenario that started this project is a slide that happens over an evening, and (a) puts a deliberate decision, plus a trace, in front of every step. (b) costs a lot and still doesn't stop root. The standing rules for agents on this machine already refuse help with forging monitors, which is another speed bump.

*Answer:* agree

**Q3.3 - Partners and Watchdog setup.** In Q2.8 you agreed every Partner gets everything, but not how many there are. A Watchdog needs one owner. The options:
- (a) One **primary Partner** owns the Healthchecks.io Watchdog, and any other Partners get the server's emails. I write a one-page setup guide for a somewhat-technical Partner. It covers creating a free account, one check with a 2-minute period and 10-minute grace (matching Q2.4), email notifications to themselves (and optionally the other Partners), and sending you the ping URL.
- (b) Every Partner owns their own Watchdog (the agent pings each one).

*Recommended:* (a). One account is the most you can ask of a non-technical helper, and Healthchecks can email several addresses from a single check. How many Partners are there today, and who's the primary?

*Answer:* agree. I'd like to be able to have multiple partners, maybe 3-4 at least, and with one primary. But again if it is more simple to initially just design for one partner who is the primary, and not add multiple partner handling yet, that's enough to get functional MVP.

**Q3.4 - Shape of the Mac agent.** Two jobs need different contexts. Connection sampling and SIP checks need root (a LaunchDaemon). Reading window sharing state needs a logged-in user session with Screen Recording permission (a LaunchAgent). The options:
- (a) **Swift**: one package with two executables, a root daemon (Tor sampling, heartbeats, sleep/wake notices, power log) and a user agent (window scan, black-region check later), talking over a local socket. Ad-hoc code-signed with a stable identity, so the Screen Recording grant survives rebuilds.
- (b) Python scripts with PyObjC for the window calls.

*Recommended:* (a). The window, power, and network APIs are native, and Swift avoids a Python runtime that's easy to break by accident. TCC (Screen Recording) grants also behave more predictably with a signed native binary. Note: if the user agent's Screen Recording grant is revoked, the next Heartbeat reports it and an Alert goes out (per Q2.5).

*Answer:* agree

**Q3.5 - Don't Alert on every sample.** A two-hour Netflix session or a Tor connection held open would fire once a minute. The options:
- (a) One Alert when a (signal, app) pair starts, then silence while it's still present, a "resolved, lasted 2h 10m" line in the Report, and a fresh Alert if it comes back after more than 30 minutes away. Heartbeat Gaps: one Alert when the gap is detected, one when Heartbeats resume.
- (b) One Alert per signal per day.

*Recommended:* (a). Partners get one email per episode, which is what a check-in is about, and the Report shows how long each lasted.

*Answer:* agree

**Q3.6 - Weekly Report content and timing.** Proposed: Sunday at 8 pm ET. Contents:
1. Each Alert episode from the week, with duration.
2. **Coverage**: hours the Mac was awake and reporting, compared with hours explained by sleep or shutdown, and any unexplained gaps.
3. Current state of each Monitor.
4. Blind Spots, as fixed text.

Should it be this?

*Recommended:* Yes. Coverage is the part that makes a quiet week mean something: "awake 31 h, reporting 31 h, no unexplained gaps" is evidence, and an empty email isn't.

*Answer:* agree

**Q3.7 - Where the Tor relay list comes from.** The options:
- (a) The server fetches Onionoo hourly, and the agent gets the current relay IP set in each Heartbeat response (or when it changes).
- (b) The agent fetches Onionoo itself.

*Recommended:* (a). That's one fetch point with its own logging. The agent only talks to our server, so a hosts-file or firewall block on `torproject.org` can't quietly blind it. If the list goes stale for more than 24 hours, it's reported in the Heartbeat and then becomes an Alert.

*Answer:* agree

## Round 4 (answered)

**Q4.1 - Record Workers as ADR 0003.** Every other service you run lives on the VPS (systemd + reverse proxy + encrypted secrets). A future reader, or an agent following repo conventions, will wonder why this one is on Workers and D1, or will "fix" it by moving it. D1 is also lock-in. Should ADR 0003 record "Server on Cloudflare Workers + Cron Triggers + D1, chosen for learning and motivation; the VPS was the faster alternative"?

*Recommended:* Yes. It's hard to reverse (D1 data and Cron), surprising next to your other ~50 services, and a real trade-off.

*Answer:* agree

*Checked:* Written as [ADR 0003](../../adr/0003-server-on-cloudflare-workers.md).

**Q4.2 - Server address and sender.** The options:
- (a) The Worker on a custom subdomain of a domain you already have, with Resend sending from an `alerts@` address on it.
- (b) The default `*.workers.dev` URL, with the same sender.

*Recommended:* (a). The zone is already on Cloudflare, so it costs one route. A stable name the agent hard-codes outlives a renamed Worker. The sender domain is already verified in Resend.

*Checked:* `nightloch.com` and `nightloch.app` both already use Cloudflare nameservers (`alexa`/`jasper`), with registration at a separate registrar, so a Worker custom domain needs no DNS move. Right now `app.nightloch.com` returns a **302 to an external link page**, probably a forwarding or redirect rule left from earlier, and that has to be removed for the Worker route. No `resend._domainkey` record exists on `nightloch.com`, so the domain hasn't been verified in Resend yet.

*Answer:* agree, though use `app.nightloch.com` and `alerts@nightloch.com`, and name the project Nightloch (rename the repo too). The domain is already registered. There were two earlier attempts at this kind of project; this one is a deliberately narrow MVP, so don't take design from them. Keep `nightloch.com` for a possible marketing site after the MVP works. `nightloch.app` is also registered and will probably just redirect, with app traffic on the subdomain.

**Q4.3 - How discreet subject lines are.** Partners' phones show subjects on the lock screen, and so does yours, since you're copied. The options:
- (a) Neutral subject, specific body: subject "Accountability check-in needed", naming the Mac, and the body says what happened ("App X hid its window from screen capture at 23:14", "Tor connection from process Y").
- (b) Specific subject, e.g. "Tor detected on <Mac name>".

*Recommended:* (a). The Partner opens it anyway, and a lock screen in a meeting or a family room doesn't announce your recovery. The Watchdog's emails come from Healthchecks, and we name the check neutrally in the setup guide too.

*Answer:* agree

**Q4.4 - Agent ↔ server authentication.** Under ADR 0002 we're not defending against your own forgery, only against randoms on the internet and accidental cross-talk. The options:
- (a) A per-Mac random key, stored root-only (`/Library/...`, mode 600) and as a Worker secret. Every request is HMAC-signed over its body and timestamp, and the server rejects stale or unsigned requests.
- (b) A plain bearer token in a header.

*Recommended:* (a). It's barely more work than (b), it stops replayed Heartbeats from being accepted later, and it's the standard pattern for webhooks.

*Answer:* agree

**Q4.5 - Install and uninstall.** The options:
- (a) One install script that builds, signs, and loads both launchd jobs and walks you through the Screen Recording grant. The uninstall script sends an "uninstalling" event before it removes anything, and the event is an Alert. No quiet removal path is provided.
- (b) A signed `.pkg` installer.

*Recommended:* (a) for the MVP. A `.pkg` needs a Developer ID installer certificate, and it adds nothing for a single Mac. An honest uninstall that Alerts keeps faith with ADR 0001: removing the tool is allowed, but it's never silent. Removing it any other way becomes a Heartbeat Gap anyway.

*Answer:* agree

**Q4.6 - What D1 keeps and for how long.** The options:
- (a) Alert episodes and Monitor changes are kept **1 year**. Raw Heartbeats are kept **14 days**, then rolled up into hourly coverage rows that are also kept 1 year.
- (b) Keep everything forever.
- (c) Keep only what the next Report needs (about 8 days).

*Recommended:* (a). A year of episodes lets you and a Partner see whether things are trending, and rollups keep D1 well inside the free tier. The data is all event facts (Q1.7), so there's no screen content to worry about keeping.

*Answer:* (carried to Q5.1)

**Q4.7 - Repo layout.** The options:
- (a) A monorepo in this repo: `agent/` (Swift package: daemon + user agent + shared types), `server/` (Worker, TypeScript, `wrangler.toml`, D1 migrations), `docs/partner-setup.md` (the Watchdog guide).
- (b) Separate repos for agent and server.

*Recommended:* (a). One person, one wire protocol, and changes to that protocol land in one commit on both ends.

*Answer:* agree

**Q4.8 - Build order.** Each slice ends with a real email in your inbox. The options:
- (a) In order:
  1. Heartbeat + Watchdog ping + Heartbeat Gap Alert (with sleep/power-log handling).
  2. Monitor state in the Heartbeat (EverAccountable + this tool's own grants and SIP).
  3. Tor relay sampling.
  4. Capture-Hidden Content window flag. Research confirms it still works on macOS 26 (see Research results). First, verify it against Zoom's screen-share overlay.
  5. Weekly Report with Coverage and Blind Spots.
  6. Black-region detection.
- (b) Detection first (Tor, windows), heartbeat later.

*Recommended:* (a). Under ADR 0001, silence is the mechanism every other signal depends on. A detector without a Heartbeat can be switched off without anyone knowing. Slice 1 alone already makes "kill the agent" visible.

*Answer:* agree

**Q4.9 - How to track the work.** The repo's agent docs say issues live in GitHub (`gh`), with triage labels. Once this grilling is done, should I write one spec issue (the settled decisions + ADRs) and one `ready-for-agent` issue per slice from Q4.8?

*Recommended:* Yes, after you confirm we've reached a shared understanding. I won't create issues before then.

*Answer:* yes, though i'll run the to-spec then to-tickets skills for this.

**Q4.10 - Add a second window sensor?** (Added after you started Round 4, from the window research.) The flag alone misses windows hidden by paths that leave it at `1`. Comparing CGWindowList against ScreenCaptureKit's window list catches some of those: a window CG lists but SCK leaves out is suspect. But one Apple DTS thread treated that difference as a possible OS bug, so it may change or vanish in an update, and it needs filtering (Spaces, desktop windows) to avoid false positives. The options:
- (a) Flag sensor only for the MVP. Add the comparison later, behind real-data tuning, and list "windows hidden without the flag" as a Blind Spot until then.
- (b) Build both in slice 4. A comparison hit becomes an Alert worded more softly ("App X has a window screen capture may not see").
- (c) Flag only, permanently. Black-region detection (slice 6) is the backstop.

*Recommended:* (a). The flag is precise and cheap. The comparison rests on behavior Apple may treat as a bug, so it needs tuning against real data before it can Alert. Listing the gap as a Blind Spot keeps the Report honest in the meantime.

*Answer:* agree

## Round 5 (answered)

**Q5.1 - What D1 keeps and for how long (Q4.6, carried over).** Q4.6 has no answer yet. D1 is the Worker's SQLite database (see chat). A year of everything is a few MB, so this is about keeping data to a minimum and keeping it tidy, not about space. The options:
- (a) Alert episodes and Monitor changes kept **1 year**. Raw Heartbeats kept **14 days**, then rolled up into hourly coverage rows, also kept 1 year.
- (b) Keep everything forever.
- (c) Keep only what the next Report needs (about 8 days).

*Recommended:* (a). A year of episodes shows whether things are trending, and nothing stored is screen content.

*Answer:* agree

**Q5.2 - When the rename to Nightloch happens.** You want the directory and GitHub repo renamed from `tor-accountability` to `nightloch`. A GitHub rename redirects the old URL, but the local path changes, and so does this Claude project's memory folder (it's keyed by path). The options:
- (a) Rename now, before `to-spec`/`to-tickets`, so the spec and tickets are filed under the final name. I'd run `gh repo rename nightloch`, update `origin`, and you move the folder yourself (moving it under a running session would break the session).
- (b) Rename after the MVP works.

*Recommended:* (a). Issues and links created now would otherwise point at the old name, and nothing is built yet, so it costs nothing. I'll only run the `gh` rename once you say so here.

*Answer:* agree

*Checked:* Done 2026-10-26: the GitHub repo is renamed to `nightloch` (the old URL redirects), `origin` is updated, and `AGENTS.md`'s heading is `# nightloch`. The local folder still has to be renamed by hand after the session ends.

**Q5.3 - Clearing `app.nightloch.com`.** It currently 302s to an external link page. That's probably a Cloudflare redirect/page rule or a proxied record from an earlier attempt. The Worker's custom domain can't take the hostname while that's there. The options:
- (a) Remove the redirect only for `app.`, and keep it for the apex and `www` until the marketing site exists.
- (b) Remove it everywhere.

*Recommended:* (a). The apex can keep pointing at your link page until `nightloch.com` gets a real site. Setting up the Worker in slice 1 includes this, and so does verifying `nightloch.com` in Resend (DKIM/SPF records for `alerts@`).

*Answer:* agree

## Settled by earlier answers (shout if any is wrong)

- The person keeps sudo/admin on the Mac (from the prompt), so nothing on the Mac can be made tamper-proof. It can only be made tamper-evident.
- Tools like Santa that restrict what can run are ruled out for the same reason (from the prompt).
- The browser in the scenario is built off-machine (an agent in a cloud container), so detection has to happen on the Mac when it runs, not when it's built.
- **Capture-Hidden Content** is a detection target in its own right, and not only when it shows up alongside Tor (Monitored User, chat). It covers windows that opt out of capture and copy-protected video.
- Streaming services (Netflix etc.) will trigger Capture-Hidden Content alerts, and that's intended. There's no allowlist for them, because they aren't needed (Monitored User, chat).
- Detection has to watch for the effect (content missing from capture), not just one mechanism such as the window flag, because copy-protected video is hidden without that flag.
- Scope is Q1.1 (b): Tor, Capture-Hidden Content, and tampering with Monitors (EverAccountable, TechLockdown, this tool). VPN/proxy/DoH are reported only where it's cheap, and other devices are a known gap.
- The tool never blocks, kills, or prevents anything (Q1.2, ADR 0001). If network observation uses a content filter, the filter passes every flow.
- A Heartbeat Gap while the Mac is awake is an Alert (Q1.3). Detecting tampering locally is nice to have, not essential, because tampering ends up as a Heartbeat change or a gap.
- The tool is a standalone companion with its own agent on the Mac and its own server. EverAccountable stays installed unchanged and nothing integrates with it (Q1.4).
- It's single-user and self-hosted: one Mac, your Partners. Nothing multi-tenant, though the design shouldn't rule that out later (Q1.5).
- Alerts go out right away, and a Report goes out weekly (Q1.6).
- **Email only, sent through Resend, at first.** SMS is deferred (Q1.6).
- Alerts and Reports carry only the facts of each event (what, when, which process). The server never receives screenshots or screen content (Q1.7). Any local pixel analysis for black-region detection discards the frames on the Mac.
- Since Q1.5 makes you the server's operator, the server's trustworthiness was an open question. Q2.1 answered it.
- **There are two independent alert paths** (Q2.1). The server sends detailed Alerts. A **Watchdog** (Healthchecks.io), owned by a Partner, catches the server or Resend being silenced. The agent pings both.
- Partner-facing setup has to suit a somewhat-but-not-very technical person: a short checklist, no CLI (Q2.1).
- Changes to server config (recipients, alert settings, Resend key) are themselves Alerts, showing old and new values (Q2.1).
- The server is a small custom service, not Wazuh or Elastic (Q2.2).
- Heartbeats go out every 60 s. A Heartbeat Gap is more than 10 min without a Heartbeat and without a sleep/shutdown notice, checked against the Mac's own power log after wake (Q2.4).
- **The MVP watches only two Monitors: EverAccountable** (process running, Screen Recording held) **and this tool** (its Screen Recording permission, network sampling active, SIP enabled). TechLockdown and Covenant Eyes are out, since EverAccountable is the system relied on and Covenant Eyes is being cancelled (Q2.5). This narrows the Q1.1 bullet above: tampering with TechLockdown isn't watched in the MVP.
- Both Capture-Hidden Content signals are Alerts, worded differently. The window-flag sensor ships first and black-region detection follows (Q2.6).
- Tor detection starts with root sampling of open connections against the full relay list, plus a process check. No content filter and no Apple Developer Program needed for the MVP (Q2.7).
- Every Partner gets every Alert and the weekly Report, and you're copied on all of them (Q2.8).
- Every Report ends with the fixed list of **Blind Spots** (Q2.9). The list so far: bridged Tor (obfs4, webtunnel, Snowflake), other devices, VPN/proxy/DoH, and TechLockdown tampering.
- `GLOSSARY.md` now also defines **Watchdog** and **Blind Spot**.
- **The server is on Cloudflare Workers from the start**: Workers + Cron Triggers + D1 + Resend's HTTP API. It doesn't go on the VPS (Q3.1). Cron Triggers run every minute, which is enough for Q2.4's 10-minute gap rule. Since the VPS's encrypted-secrets setup isn't available there, Resend and HMAC secrets become Worker secrets.
- Q2.1 (b) on Workers: the Worker stores a hash of its config (recipients, thresholds, which secrets are present) in D1, checks it on every Cron run, and Alerts with old and new values when it changes. A redeploy that changes recipients can't happen quietly.
- **ADR 0002**: tamper-evident against impulse, not against forgery (Q3.2). Heartbeats carry the hardware serial and uptime. "A deliberately forged agent" joins the Blind Spots.
- **The MVP has one Partner (the primary), plus you on copy** (Q3.3). Partners are still stored as a list, so 3–4 later means adding entries, not redesigning. The primary owns the Watchdog.
- The agent is Swift: one package with a root LaunchDaemon and a per-user LaunchAgent that talk over a local socket, ad-hoc signed with a stable identity (Q3.4).
- There's one Alert per episode, with a resolution line in the Report, and a fresh Alert after more than 30 min away. A Heartbeat Gap gets an Alert at the start and one at the end (Q3.5).
- The weekly Report goes out Sunday at 8 pm ET with episodes, Coverage, Monitor state, and Blind Spots (Q3.6).
- The server fetches Onionoo hourly and pushes the relay set to the agent. A list more than 24 h stale is an Alert (Q3.7).
- **The product is named Nightloch** (Q4.2). The Worker is at `app.nightloch.com`, and mail comes from `alerts@nightloch.com`. `nightloch.com` is held for a later marketing site, and `nightloch.app` will probably just redirect. Earlier attempts are history only. Don't take design from them, because this one stays narrow on purpose. The glossary's title is now Nightloch.
- ADR 0003: the server is on Workers + D1, deliberately not on the VPS (Q4.1).
- Subjects are neutral ("Accountability check-in needed", naming the Mac) and bodies are specific. The Watchdog check gets a neutral name too (Q4.3).
- Requests are HMAC-signed over body and timestamp with a per-Mac key. The key is root-only on the Mac and a Worker secret on the server, and stale or unsigned requests are rejected (Q4.4).
- Install is one script that builds, signs, loads both launchd jobs, and guides you through the Screen Recording grant. Uninstall sends an "uninstalling" Alert first. There's no quiet removal path (Q4.5).
- It's a monorepo: `agent/` (Swift), `server/` (Worker, TypeScript, D1 migrations), and `docs/partner-setup.md` (Q4.7).
- **Build order**: (1) Heartbeat + Watchdog + Heartbeat Gap Alert, (2) Monitor state, (3) Tor sampling, (4) window flag (verified first against Zoom's share overlay), (5) weekly Report, (6) black-region detection. Each slice ends with a real email (Q4.8).
- After the grilling, you'll run `to-spec` and then `to-tickets` yourself. I won't create issues (Q4.9).
- The MVP's window sensor uses the flag only. Comparing CGWindowList with ScreenCaptureKit comes later, after tuning on real data. "Windows hidden without the flag" is a Blind Spot until then (Q4.10).
- The Blind Spots list now: bridged Tor (obfs4, webtunnel, Snowflake), other devices, VPN/proxy/DoH, TechLockdown tampering, a deliberately forged agent, and windows hidden without the flag.
- D1 retention: Alert episodes and Monitor changes are kept 1 year. Raw Heartbeats are kept 14 days, then rolled up into hourly coverage rows that are kept 1 year (Q5.1).
- The repo is renamed to `nightloch` before `to-spec`/`to-tickets` (Q5.2).
- Slice 1 setup includes removing the `app.nightloch.com` redirect (the apex and `www` keep theirs) and verifying `nightloch.com` in Resend for `alerts@` (Q5.3).
- **Window-sensor tests can't create a hidden window**, because the workstation rule forbids implementing `NSWindowSharingNone`, even as a fixture. Unit tests feed the sensor recorded or synthetic window-list data. Real-world checks have to use a third-party app that already hides its windows. Zoom's screen-share overlay is the candidate (see Research results).

## Research results (2026-10-26)

### EverAccountable (bears on Q1.4)

- EverAccountable doesn't publish any claim that it detects Tor, VPNs, proxies, or capture-hidden windows. It lists "Screenshot Accountability" and "Uninstall Alerts" with no detail. Confirmed by https://everaccountable.com/how-it-works/. Treat this as "no published claim", not "confirmed absent". The help center returned 403 to automated fetches.
- There's no API, webhook, or integrations page, so nothing on record lets another tool push events into its partner reports. That points to Q1.4 (a), a companion with its own notification channel. Confirmed by searching everaccountable.com (an absence, so not conclusive).
- Report delivery and frequency aren't documented. For comparison, Accountable2You sends daily and weekly email summaries plus alerts triggered by activity: https://support.accountable2you.com/article/815-email-summary-reports

### Capture-Hidden Content

- **Windows that opt out of capture are detectable.** `CGWindowListCopyWindowInfo` returns `kCGWindowSharingState` for each window, with the value `kCGWindowSharingNone` for windows hidden from capture. It's documented and not deprecated (macOS 10.5+). Confirmed by docs: https://developer.apple.com/documentation/coregraphics/kcgwindowsharingstate. **Unconfirmed:** whether it still reports correctly on macOS 15/26. That needs a two-window test before we build on it.
- Reading the sharing state **needs Screen Recording permission**. WWDC19 session 701 says "the window name and sharing state are not available, unless the user has preapproved the app for screen recording". This corrects an earlier unconfirmed note that said otherwise. The agent can check its own grant with `CGPreflightScreenCaptureAccess()`. Confirmed by WWDC transcript and the SDK header (see existing-solutions.md).
- ScreenCaptureKit (`SCShareableContent`) has no documented property for "excluded from capture". **Don't use** CGWindowList-vs-SCShareableContent comparison as a signal. Apple DTS treated that behavior as a possible OS bug (FB21115847, Nov 2025), so it can't be relied on. Confirmed by existing-solutions.md. Docs: https://developer.apple.com/documentation/screencapturekit/scshareablecontent
- **Copy-protected video has no flag.** Apple documents that FairPlay video "will be blacked out" in screen recordings and in QuickTime on macOS: https://developer.apple.com/library/content/qa/qa1970/_index.html. Neither CGWindowList nor ScreenCaptureKit exposes this. Black regions in a capture of a window that's playing audio are the only signal on record. Confirmed by docs (no API is documented). This agrees with "watch the effect, not the mechanism" in the settled list.
- Black-region detection will also fire on legitimate streaming, dark UI, screensavers, and some DisplayLink setups (the DisplayLink case is unconfirmed). The Monitored User accepts streaming false positives. Whether this signal should carry the same Alert weight as a window that opts out is a question for Round 2.
- Screen Recording permission may expire periodically on Sequoia and later (third-party report, unconfirmed). Losing it would quietly blind the pixel-based detector, so it belongs on the heartbeat.

### Tor

- Official lists: the exit list (https://check.torproject.org/torbulkexitlist), all relays via Onionoo (https://metrics.torproject.org/onionoo.html), and hourly consensuses via CollecTor (https://metrics.torproject.org/collector.html). Confirmed by fetch and docs.
- A Tor client connects to a guard relay, not an exit, so matching has to use the **full relay list**. Matching against the exit list alone misses ordinary client use. Confirmed by Onionoo/Tor docs.
- **Bridges (obfs4, webtunnel) aren't in any public list.** Onionoo replaces their addresses with placeholders: https://support.torproject.org/censorship/censorship-7/ and https://bridges.torproject.org/options. Snowflake and meek go through large CDN or cloud endpoints (unconfirmed from a Tor primary source). So relay-IP matching **can't see bridged Tor**, and that's a known gap.
- Tor can be built into any app as a library (Arti, libtor-sys), so checking process names or binary paths isn't reliable. Confirmed by https://docs.rs/arti-client/latest/arti_client/ and https://docs.rs/libtor-sys/
- **Seeing each connection:** a NetworkExtension content filter (`NEFilterDataProvider`) sees every flow, tagged with the app that opened it. It needs a Developer ID–signed system extension, and the docs describe no special Apple approval: https://developer.apple.com/documentation/networkextension/nefilterdataprovider. Endpoint Security has no events for IP sockets, so it can't do this job: https://developer.apple.com/documentation/endpointsecurity/es_event_type_t. Sampling with `nettop`/`lsof` misses short-lived connections (unconfirmed).

### Tampering (bears on Q1.3)

- An Endpoint Security client needs an entitlement that Apple has to approve ("You must request this entitlement from Apple"): https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.developer.endpoint-security.client
- With SIP enabled, `systemextensionsctl uninstall` refuses to run (macOS 15.2+), but deleting the container app or a deactivation request removes the extension. Apple DTS says there's no definitive way to stop root from removing it. Confirmed by https://developer.apple.com/forums/thread/773002 and https://developer.apple.com/forums/thread/677076
- No documented audit log for removing a system extension was found (unconfirmed absence). This supports Q1.3 (a): removing the extension, a change in SIP state, and losing Screen Recording permission all need to show up as heartbeat contents or heartbeat gaps. None of them can be counted on to send a notification.

### Existing solutions (full write-up: `docs/research/existing-solutions.md`)

- **Nothing on the market does this.** None of the 27 candidates surveyed (accountability apps, Mac firewalls and DNS filters, open-source EDR) has a primary-source claim of Tor detection on macOS or of detecting capture-hidden windows. Confirmed by vendor docs, and by grepping the osquery, Wazuh, and Elastic rule sources for the window APIs (zero hits).
- **Shipped Tor rules face the wrong way.** All 803 ET Open `tor.rules` alerts are inbound (`-> $HOME_NET`). They catch Tor users reaching your network, not a laptop connecting out to a guard relay. Wazuh ships no Tor rules, Elastic's only one has been deprecated since 2021, and Zeek ships none. Confirmed by source.
- **Heartbeat gaps are already solved server-side** in open source: Wazuh rule 504 (agent disconnected, 15-minute default) and Elastic Agent's offline rules (5 minutes). Commercially, EverAccountable's published threshold for a silent device is **21 days**, and it shows up inside the partner's report. Accountable2You, Canopy, Tech Lockdown, and Net Nanny have no silent-device alert on macOS. Confirmed by vendor docs.
- **No tool combines per-process attribution with remote reporting.** Little Snitch and LuLu alert only locally (LuLu transmits nothing). NextDNS and Tech Lockdown report to a cloud but can't attribute traffic to a process. Objective-See tools alert the person at the keyboard. Confirmed by vendor docs.
- **Every vendor admits an admin can defeat it.** Santa's removal resistance is MDM-only. Canopy says it won't survive a reset. Qustodio's answer is to remove admin rights. This supports Q1.2 (report-only) and makes Q1.3 the mechanism everything rests on. Confirmed by vendor docs.
- **Precedent for reporting that the monitor can't see:** Covenant Eyes "will notify allies if incognito or private browsing is used" even though it can't take screenshots there. That's the same pattern as Q1.7 (a), so partners already accept it. Confirmed by snippets of the vendor's FAQ.
- **On the test Mac:** read-only `systemextensionsctl list` shows Covenant Eyes' `com.Cvnt.ce.FirewallExtension` as `[activated disabled]`. A monitor can sit installed but not enforcing, and no vendor surfaces that, but its health is readable. That makes "another monitor isn't running" a cheap signal. Confirmed by local command.
- The verdict is **combine, then build**. The pieces to build: a Capture-Hidden Content sensor, outbound Tor detection, reading other monitors' health, and plain-language alerts to partners. The heartbeat server could reuse Wazuh/Elastic or be a small custom service (a Round 2 question).
- Still unconfirmed: what Covenant Eyes does on tamper and with admin rights (its help center returned 403), and whether the unified log durably keeps TCC grant changes and extension removals.

### Window sharing state on macOS 26 (full write-up: `docs/research/window-sharing-state-macos-26.md`)

- **The flag still works on macOS 26.** `kCGWindowSharingState`, `NSWindow.sharingType`, and `CGWindowListCopyWindowInfo` have no deprecation attribute in the test Mac's SDK headers. Microsoft Teams overlay windows read `0` on macOS 26 (build 26A428) while its ordinary windows read `1` (github.com/peetzweg/opendisplay/issues/289). Confirmed by the local SDK header and an issue report, with two more sightings on 26.x.
- **The all-`1` scan on the test Mac is the normal baseline.** ReadOnly is the default for every window. A `0` is a true positive, and a `1` is only weak evidence that nothing is hidden.
- **False negatives are the real weakness.** Apple DTS: the flag governs the CGWindow layer only, and "virtually all screen recording/remote control app opperate below the window level". Electron's docs say ScreenCaptureKit-based apps capture windows "despite win.setContentProtection(true)". Chromium has reportedly moved macOS content protection to an undocumented path that may leave the flag at `1` (unconfirmed). See the write-up for sources.
- **Contradicts the earlier research.** This write-up proposes a second sensor that compares CGWindowList against `SCShareableContent.windows` (in the Teams case, hidden windows were missing from ScreenCaptureKit's list). The earlier survey said not to rely on that comparison, because Apple DTS treated the behavior as a possible OS bug (FB21115847). That's Q4.10.
- There's no notification when a window's sharing state changes (DTS), so the sensor has to poll. Screen Recording permission is still needed, or owner names come back nil on macOS 26 and the Alert can't say which app.
- **Manual positive check without making a hidden window:** Zoom is installed, and its control-bar overlays during a screen share are a likely `0`. Scan while that toolbar is showing. Not Signal Desktop, whose Screen Security is Windows-only in source. Password managers haven't shipped the feature.
- Known false-positive mode: ordinary windows read `0` inside Apple Virtualization Framework VMs.
- **Unknown, and it matters for the threat:** whether EverAccountable captures through ScreenCaptureKit (which may ignore `.none` on newer macOS) or through older CG APIs (which respect it). That decides whether a `.none` browser actually hides from EverAccountable. It doesn't change the plan, since a `0` is still a deliberate act worth an Alert.

## Waiting on research

(none)
