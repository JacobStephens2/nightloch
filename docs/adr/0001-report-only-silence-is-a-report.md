# Report-only, and silence is a report

The monitored user keeps sudo/admin on the Mac, so anything the tool blocks or locks can be removed by that same user. Every vendor surveyed admits this (see `docs/research/existing-solutions.md`). We decided the tool never blocks, kills, or prevents anything. It only observes and tells the Partners. Because the agent itself can be stopped, deleted, or cut off from the network, the server expects a regular Heartbeat, and a Heartbeat Gap while the Mac is awake is an Alert, the same as a detection.

## Considered Options

- **Block where possible** (kill Tor processes, drop relay connections). Rejected: it turns accountability into a puzzle for an admin to solve, and once the puzzle is solved the tool also looks defeated. Reporting puts the cost on the relationship.
- **Report Heartbeat Gaps only in the periodic Report.** Rejected: a lapse happens within one evening, so a weekly digest arrives too late. EverAccountable's published silent-device threshold is 21 days.

## Consequences

- Network observation must always let traffic through. A content filter, if we use one, is configured to pass every flow.
- Tampering doesn't need to be detected locally. Uninstalling, revoking permissions, or killing the agent either shows up in the next Heartbeat or causes a Heartbeat Gap.
- The server has to tell sleep and shutdown apart from tampering, or Partners will learn to ignore Heartbeat Gap Alerts.

## Amendment, 2026-12-14: the Mac can explain a gap as offline time

On 2026-12-14 the Mac lost Wi-Fi for 10 minutes, and the Dashboard showed the same entry a killed agent would leave. A gap that ordinary Wi-Fi trouble produces teaches Partners to ignore gaps.

After reconnecting, the agent now reports when the Mac had no network connection. If that covers the gap, with the same 10-minute allowance as sleep, the gap is an **Offline Gap**. It is still recorded, with its reason, but under "Other detections" instead of "Needs a conversation".

Being cut off from the network on purpose is still worth noticing, so the explanation is narrow:

- **The whole Mac must be offline.** If macOS has a route out and only Nightloch's server can't be reached, the gap stays unexplained. So does an internet outage while the Mac stays connected to the router.
- **Nightloch must have run throughout.** Offline periods are kept only in the daemon's memory, a pause in its polling ends a period, and each report says when the daemon started. A gap it was stopped, suspended, or restarted during stays unexplained.
- **Being offline doesn't hide detections.** The agent keeps what it couldn't send and delivers it on reconnecting, with the time it was seen and the same delivery as if it were live. These are in memory too, so stopping the daemon loses them but leaves the gap unexplained.

The next Heartbeat or wake report settles the gap, so the offline report has to arrive first. The agent holds them back for about a minute of failed tries, counted only while the Mac is connected (#128).

A forged offline report is possible, as any forged report is (ADR 0002).

If gaps return to email (ADR 0004), an Offline Gap will still email when it passes 10 minutes, because the Mac can't explain it until it reconnects. The "Heartbeats resumed" email then gives the reason.

## Amendment, 2026-12-14: a shutdown notice has to be confirmed

The daemon crashed on SIGTERM instead of sending its shutdown notice, so turning the Mac off looked like an unexplained gap. Fixing only the crash would have opened a hole: stopping the daemon by hand sends the same notice, and the server excused any silence after it.

- **The daemon reports the power log each time it starts**, before its first Heartbeat, with shutdown and startup times from macOS's login records (what `last` reads). The server excuses the silence only if those cover it, whether or not the notice arrived.
- **An unconfirmed notice counts as a gap.** If a Heartbeat comes after more than 10 minutes of silence and no report settled the notice, the gap is unexplained.
- **Offline time after a startup counts**, even though the daemon is new, because the Mac starting up is why it's new.

Losing power or a system crash leaves no shutdown record, so it stays an unexplained gap. If Nightloch is stopped and never started again, the Dashboard shows the Mac as "Shut down" for as long as that lasts. It can't tell that from a Mac that is really off.

## Amendment, 2026-12-22: device admin on a Phone

Nightloch on a Phone will be a device admin app, so that Partners are emailed when someone starts to remove it. As a side effect Android won't uninstall it until device admin is turned off, which the Monitored User can do at any time. ADR 0010 explains why that exception is worth it.

## Amendment, 2026-12-31: a Clock Ledger settles a silence

Explaining a silence took three messages (a power log, an offline report and a Heartbeat) that had to arrive in the right order. When one was late, an ordinary silence looked like Nightloch had been stopped (#128).

Every Heartbeat and wake report now carries a **Clock Ledger**: running totals of the seconds the Device spent online, offline, resting, asleep, switched off, without power, and awake with Nightloch not running. They come from two of the Device's own clocks, one that pauses during sleep and one that doesn't. Totals only grow, so the server compares any two of them and doesn't need the messages in between.

- **Nightloch not running for more than 60 seconds is always recorded**, however short the silence, even next to a sleep or a shutdown. So is a power loss or a crash, with its own label, because nobody can tell what happened just before it. A battery that dies while the Mac is asleep counts as sleep, since nobody could use the Mac then either.
- **Closed-lid wake-ups are their own kind of time.** The Mac wakes many times a night with the lid closed. Nightloch runs then but sends sleep notices instead of Heartbeats, so that time is explained like sleep.
- **Waiting to be logged in to or unlocked isn't a stop.** Nightloch can't start until then, and nobody can use the Device either. Starting late counts from the first login on a Mac, and from the first unlock on a Phone.
- **The totals are kept in a file**, unlike offline periods, which stay in memory. Saving them doesn't excuse a stop: the time between the last save and the next start is what counts as not running (a Phone can narrow that down, see 2027-01-02). If the file is lost, that is always recorded, because nothing else shows that Nightloch ran.
- **A forged ledger is possible**, as any forged report is (ADR 0002).
- **Devices that don't send one are judged as before** (ADR 0007).

A ledger explains a silence only once the Device is back. While it's quiet, the server still can't tell a stopped Nightloch from lost Wi-Fi.

**Still unexplained: online, but the server couldn't be reached.** The ledger now shows that Nightloch kept running through it, and the entry says so. It needs a conversation as before, because blocking one host looks the same. Setting `EXPLAIN_SERVER_UNREACHABLE` would list it with Offline Gaps instead, and turning that on tells Partners, as any policy change does.

## Amendment, 2027-01-02: a Phone uses Android's record of when Nightloch ended

A Phone saves its Clock Ledger every 25 seconds. Counting everything since the last save as not running turned a 45-second stop into one of over a minute, which needs a conversation (#147).

When Nightloch starts again without the Phone having restarted, it now asks Android when its earlier process ended, and counts the stop from then. The seconds before that count as running.

**Any doubt still counts the whole time since the last save**, so a stop can come out too long but never too short. That covers Android having no record of it or more than one, the Phone's date having changed, and Nightloch having ended over 30 awake seconds after its last save, when it should have saved again. Some false entries can remain for those reasons.

**A process that is frozen and then carries on is still timed from its last save.** It never ended, so there is no record of when it froze. A freeze of about 40 seconds can still be recorded as over a minute.

- **The limit is still 60 seconds between two check-ins**, not for each stop. Two stops of 35 seconds with no check-in between them are recorded.
- **Parts of a second are rounded up on a Phone**, because 60.5 seconds sent as 60 would go unrecorded.
- **A Mac still counts from its last save.** It saves every 5 seconds.
