# Nightloch

Accountability for someone who wants to stop looking at pornography and has chosen to add friction and accountability on their own Mac and Android phone, while keeping full control of them. It makes evasion of the screen and network monitors visible to accountability partners rather than trying to prevent it.

## People

**Monitored User**:
The person being held accountable, by their own choice, who uses the **Devices** and keeps full control of them.
_Avoid_: user (ambiguous), client, subject

**Partner**:
A person who receives Alerts and Reports about the Monitored User and checks in with them.
_Avoid_: ally, accountability partner (fine in prose, but the term is Partner), admin

**Operator**:
The person who runs the hosted Nightloch service and reviews **Access Requests**. They receive the email address and creation time of each new **Account**. Apart from their own **Account**, they see only support details (each **Device**'s last Heartbeat and Nightloch version), never anyone's Episodes or Email History. See ADR 0012.
_Avoid_: admin, owner, maintainer

**Account**:
One **Monitored User**'s space on the hosted service: their **Devices**, **Partners**, Episodes, Reports and Email History. Each belongs to the Monitored User, and none can see another.
_Avoid_: tenant, workspace, organization

**Enrollment Code**:
A one-time code shown on the Monitored User's Dashboard that ties a newly installed **Device** to their **Account**. Partners are told when a Device is added. See ADR 0008.
_Avoid_: license key, activation code, pairing code

**Departure**:
The 7-day wait between the Monitored User asking to delete their **Account** or remove a **Device** and it taking effect. Partners are told at the start, the Device keeps reporting, and the Monitored User can cancel. See ADR 0008.
_Avoid_: cancellation, unsubscribe, deletion (fine in prose)

**Invitation**:
An emailed link the Monitored User sends from the Dashboard to make someone a Partner. Nobody is added until the invitee accepts, and every Partner is told at both steps. See ADR 0005.
_Avoid_: request, signup

## What is watched

**Device**:
A Mac or a **Phone** that is enrolled in an **Account** and reports to it.
_Avoid_: machine, computer, endpoint

**Phone**:
An Android phone enrolled in an **Account**. Say Phone or Mac when only one is meant, and **Device** when both are.
_Avoid_: mobile, handset

**App Change**:
One app being installed on or uninstalled from a **Phone**. Partners see every one by name. Archiving counts as uninstalling and restoring as installing, but updating an app isn't an App Change.
_Avoid_: app event, package change

**Watched App**:
An app whose install on a **Phone** sends Partners an **Alert**: any browser, or a named Tor app. The list is a server setting, so Partners are told when it changes.
_Avoid_: blocked app (nothing is blocked), flagged app, blacklist

**Monitor**:
Any software that makes the Monitored User's activity visible to Partners, including EverAccountable, TechLockdown, Covenant Eyes, and this tool.
_Avoid_: blocker, filter (TechLockdown filters, but here it's a Monitor)

**Capture-Hidden Content**:
Anything on screen that ordinary macOS screen capture can't see, whether the window opts out of capture or the content is copy-protected video. Streaming services count too, and those false positives are accepted.
_Avoid_: unscreenshottable window, capture-blocked window, DRM content (too narrow on its own)

## What Partners receive

**Heartbeat**:
A regular check-in from a **Device** to the server. It says the tool is alive and gives the state of the Monitors.
_Avoid_: ping, keepalive

**Heartbeat Gap**:
A stretch of time with no Heartbeat from a **Device** that should have been sending them, with no sleep or shutdown to explain it. It is treated as an Alert in its own right.
_Avoid_: outage, offline

**Offline Gap**:
A Heartbeat Gap the **Device** explained after reconnecting: it had no network connection, and Nightloch ran throughout. It is still an Episode, but not one that needs a conversation. See ADR 0001.
_Avoid_: false alarm (the silence was real), outage

**Clock Ledger**:
A **Device**'s running totals of how it has spent its time: online, offline, resting, asleep, switched off, without power, or awake with Nightloch not running. Every Heartbeat carries it, and the server compares two of them to explain a silence. See ADR 0001.
_Avoid_: uptime, log

**Alert**:
An immediate message to Partners about one high-confidence event, carrying only the facts of the event and never any screen content.
_Avoid_: notification, warning, alarm

**Watchdog**:
A dead-man's switch held in a Partner's own account. It emails the Partner when the Mac's pings stop, without depending on the Monitored User's server.
_Avoid_: uptime monitor, healthcheck (that's the vendor's name)

**Blind Spot**:
A known way activity can escape this tool, which every Report states so that a clean Report is never read as proof. The Dashboard doesn't list them, so it doesn't suggest ways around Nightloch.
_Avoid_: limitation, gap (gap is reserved for Heartbeat Gap)

**Report**:
A periodic digest for Partners that covers quiet stretches as well as events.
_Avoid_: summary, digest (fine in prose)

**Dashboard**:
A web page where Partners and the Monitored User sign in with an emailed link to see what needs a conversation, Coverage, and every Episode. Partners pull from it; Alerts push.
_Avoid_: portal, admin panel

**Episode**:
One stretch of the same detection (signal and app) on one **Device**, from its first sighting until 30 minutes pass without another. Each install of a **Watched App** is its own Episode, over when the app is removed or after 30 minutes, whichever comes first. A **Phone**'s device admin Episode starts when the Phone reports device admin is off and stays open until it reports device admin is on again. See ADR 0010.
_Avoid_: incident, event

**Dashboard-Only Delivery**:
An Episode recorded on the Dashboard and counted in the Report, but not sent as an Alert. Used for detectors still being tuned, so false alarms don't teach Partners to ignore Alerts. See ADR 0004.
_Avoid_: muted, silenced

**Known False Alarm**:
An Episode labelled with the reason it wasn't real. It stays on the Dashboard, set apart from the rest. Only a migration in this repo can add the label. See ADR 0004.
_Avoid_: dismissed, resolved, ignored

**Talked About**:
A mark a Partner puts on a finished Episode to say the conversation happened. It records who and when, and the Partner can undo it. The Monitored User can't set it. See ADR 0004.
_Avoid_: dismissed, resolved, acknowledged

**Email History**:
Emails Nightloch sent or tried to send for an **Account** in the last 90 days (the latest 200), shown on the Dashboard to Partners and the Monitored User. Sign-in and invitation links are removed before it's stored, and an Access Request is recorded without the requester's details.
_Avoid_: outbox, mail log

**Signup**:
A person confirms their email to create their own **Account** as a **Monitored User**. Someone who is already a **Partner** can sign up with the same address.

**Access Request**:
A message someone sends from the public site at nightloch.com asking the **Operator** to approve an **Account** when **Signup** is full. It's emailed to the **Operator**, and it grants nothing by itself. The Email History records only that one arrived, not who sent it.
_Avoid_: signup, registration

**Coverage**:
How much of a period a **Device** was awake and sending Heartbeats, explained as asleep or shut down, explained as offline, or silent without explanation.
_Avoid_: uptime

**Release**:
A numbered, signed Nightloch installer published for anyone to download and compare with the source. A **Device** running an older one shows Update available on the Dashboard; installing is always done by the **Monitored User**. See ADR 0007.
_Avoid_: build, update (as a noun), version (fine in prose)
