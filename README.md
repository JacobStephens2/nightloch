# Nightloch

Accountability software for someone who wants to stop looking at pornography and has chosen to put friction and accountability in place to help.

Filters and screen-capture accountability apps such as EverAccountable work well until the person they protect, who usually keeps admin rights on their own Mac, finds a way around them: Tor, a window that screen capture can't see, or simply stopping the monitor. Nightloch watches for those ways around and tells the person's accountability Partners. It doesn't block anything. Anything it blocked, an admin could unblock. Instead it makes getting around the other tools visible, so the conversation happens.

## What it detects

- Tor running, or connections to Tor relays
- Content hidden from screen capture: windows that opt out of capture, and copy-protected video
- EverAccountable stopping or losing its Screen Recording permission, and System Integrity Protection being turned off
- Nightloch itself going quiet, with sleep, shutdown and lost Wi-Fi told apart from being stopped
- Nightloch being uninstalled, or its server settings changing

It never captures what's on the screen. Partners get event facts only: what, when, and which app.

## How it works

- **A Mac agent** (`agent/`, Swift): a root daemon and a per-user agent that check every few seconds and send a signed Heartbeat about once a minute.
- **A server** (`server/`, Cloudflare Workers and D1): receives Heartbeats and detections, emails Partners Alerts and a weekly Report, and serves a Dashboard where Partners see what needs a conversation.
- **A Partner-owned Watchdog** ([guide](docs/partner-watchdog-guide.md)): a free Healthchecks.io check in the Partner's own account, which emails them if the Mac stops pinging, even if the server is switched off.

The design reasons are in [`docs/adr/`](docs/adr/), and the terms are defined in [`GLOSSARY.md`](GLOSSARY.md). Start with [ADR 0001](docs/adr/0001-report-only-silence-is-a-report.md): report only, and silence is a report.

## Installing

Download the signed installer from the [latest Release](https://github.com/JacobStephens2/nightloch/releases/latest). It asks for an Enrollment Code from your Nightloch Dashboard on a first install or if Nightloch refuses this Mac's existing signing key. It then walks you through allowing Screen Recording and Full Disk Access. Reinstalling keeps the Mac's permissions and reuses a signing key Nightloch still accepts. There are no automatic updates ([ADR 0007](docs/adr/0007-signed-installer-from-github-releases-no-auto-update.md)): the Dashboard says when one is available.

To build from source instead: `sudo ./scripts/install.sh`.

Releases are made on the Operator's Mac with `scripts/release.sh <version>`. It builds, signs, notarizes and publishes the installer, and stops without publishing if signing or notarization fails.

## Limits

Nightloch makes impulsive evasion visible. It isn't built to stop someone determined to forge its reports ([ADR 0002](docs/adr/0002-tamper-evident-against-impulse-not-forgery.md)), and it can't see other devices. The weekly Report lists what it can't see.
