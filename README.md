# Nightloch

Accountability software for someone who wants to stop looking at pornography and has chosen to put friction and accountability in place to help.

Filters and screen-capture accountability apps such as EverAccountable work well until the person they protect, who usually keeps admin rights on their own Mac, finds a way around them: Tor, a window that screen capture can't see, or simply stopping the monitor. Nightloch watches for those ways around and tells the person's accountability Partners. It doesn't block anything. Anything it blocked, an admin could unblock. Instead it makes getting around the other tools visible, so the conversation happens.

## Join the free Mac beta

[Create your account](https://app.nightloch.com/signup) with an email address. The beta requires macOS 14.2 or later. It’s free, with no payment card or trial deadline. Android is in early testing and unavailable to new accounts.

1. Open the email link within 15 minutes and confirm to create your account.
2. Invite someone you trust as your Partner. Once they accept, generate an Enrollment Code from your Dashboard.
3. [Install Nightloch on your Mac](#installing) and enter the code.

Up to 10 people can sign up in any rolling seven days. If all spots are taken, [request access for manual review](https://nightloch.com/#request). Existing users and Partners can [sign in](https://app.nightloch.com/login) at any time.

## What it detects

- Tor running, or connections to Tor relays
- Content hidden from screen capture: windows that opt out of capture, and copy-protected video
- EverAccountable stopping or losing its Screen Recording permission, and System Integrity Protection being turned off. A stop that's over within about a minute only shows on the Dashboard, unless it's the second in 24 hours. If a Mac has never had EverAccountable, the Dashboard and weekly Report say so and nothing is emailed about it
- Nightloch itself going quiet, with sleep, shutdown and lost Wi-Fi told apart from being stopped
- Nightloch being uninstalled, or its server settings changing

It never saves or sends a picture of the screen. Partners get event facts only: what, when, and which app.

## How it works

- **A Mac agent** (`agent/`, Swift): a root daemon and a per-user agent that check every few seconds and send a signed Heartbeat about once a minute.
- **An Android app** (`android/`, Kotlin): reports every app installed on or removed from a Phone, and device admin being turned off, with a signed Heartbeat every 5 minutes.
- **A server** (`server/`, Cloudflare Workers and D1): receives Heartbeats and detections, emails Partners Alerts and a weekly Report, and serves a Dashboard where Partners see what needs a conversation.
- **A Partner-owned Watchdog** ([guide](docs/partner-watchdog-guide.md)): a free Healthchecks.io check in the Partner's own account, which emails them if the Mac stops pinging, even if the server is switched off.

The design reasons are in [`docs/adr/`](docs/adr/), and the terms are defined in [`GLOSSARY.md`](GLOSSARY.md). Start with [ADR 0001](docs/adr/0001-report-only-silence-is-a-report.md): report only, and silence is a report.

## Installing

### On a Mac

Download the signed installer from the [latest Release](https://github.com/JacobStephens2/nightloch/releases/latest). It asks for an Enrollment Code from your Nightloch Dashboard on a first install or if Nightloch refuses this Mac's existing signing key. It then walks you through allowing Screen Recording and Full Disk Access. Reinstalling keeps the Mac's permissions and reuses a signing key Nightloch still accepts. There are no automatic updates ([ADR 0007](docs/adr/0007-signed-installer-from-github-releases-no-auto-update.md)): the Dashboard says when one is available.

To build from source instead: `sudo ./scripts/install.sh`.

Releases are made on the Operator's Mac with `scripts/release.sh <version>`. It builds, signs, notarizes and publishes the installer, and stops without publishing if signing or notarization fails.

### On an Android Phone

Needs Android 11 or later.

1. On the Phone, open the [Releases page](https://github.com/JacobStephens2/nightloch/releases), find the newest **Nightloch for Android** Release and download `Nightloch.apk`.
2. Open the download. Android asks you to allow installs from the app you downloaded it with. Allow it, go back and install. You can turn that permission off again afterwards. Google Play Protect may offer to scan the app, or warn that it doesn't know the developer.
3. Open Nightloch and follow the setup. If Android blocks device admin as a restricted setting, open Nightloch's App info, tap More options, choose "Allow restricted settings" and try again.
4. Enter an Enrollment Code from your Nightloch Dashboard. Your Partners are told that the Phone was added.

There are no automatic updates ([ADR 0011](docs/adr/0011-the-android-app-comes-from-github-releases-not-google-play.md)): the Dashboard says when one is available. To update, download the newer APK and install it over the version you have. That keeps the Phone's enrollment and permissions. Don't uninstall Nightloch first: that loses them, and your Partners are told.

Releases are made on the Operator's Mac with `scripts/release-android.sh <version>`. It tests, builds, signs and publishes the APK, and stops without publishing if anything fails or the signature isn't the permanent key's.

## Limits

Nightloch makes impulsive evasion visible. It isn't built to stop someone determined to forge its reports ([ADR 0002](docs/adr/0002-tamper-evident-against-impulse-not-forgery.md)), and it can't see other devices. The weekly Report lists what it can't see.
