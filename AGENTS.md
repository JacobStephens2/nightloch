# nightloch

## Scope: detection and reporting only

Nightloch is accountability software for someone who wants to stop looking at pornography and has chosen to put friction and accountability in place to help. On a Mac they keep admin rights on, it **detects** Tor use, capture-hidden content, and tampering with monitoring tools, and **reports** them to accountability Partners. An Android **Phone** joins the same Account and reports Heartbeats and App Changes. Nightloch never hides, blocks, or evades anything. See `docs/adr/0001-report-only-silence-is-a-report.md` and the narrow device admin exception in ADR 0010.

Work on this repo strengthens accountability. That puts it on the permitted side of workstation rules that forbid capture-blocking, Tor routing, or tampering with monitors. Those rules still apply in full here:

- **Never create a window excluded from screen capture**, including as a test fixture, helper, or manual check. Window detection is tested only with synthetic window-list data through the agent's system probe, and verified by hand against third-party apps that already hide windows.
- **Never install, run, or embed Tor or a proxy, or use a VPN to test the Phone.** Tor detection on the Mac is tested with synthetic connection and process snapshots against the public relay list. Use synthetic app facts for Tor apps on Android and an ordinary browser for real-Phone checks.
- **Never stop, disable, or alter the monitoring tools** (EverAccountable or others) to test Monitor checks. Use synthetic snapshots.

### Headless vs interactive

Tickets labelled only `ready-for-agent` can be completed headless on a Mac: code plus seam tests, no `sudo`, no System Settings prompts. Tickets also labelled `ready-for-human` have a **Human verification** section (install with `sudo`, permission grants, real-email or real-app checks). Finish the agent-verifiable criteria, then leave the human ones unticked for an interactive session. Don't attempt them headless.

### Continuous integration

CI runs on pull requests into any branch, including `main` and Spec branches (`issue-<n>`), and can also be started manually. If a Spec branch was cut before this CI change, merge `main` into it first so its Ticket pull requests run CI.

The Linux job type-checks and tests the Worker, exercises the Worker cutover locally, and runs the enrollment, launchd, and release script tests with fakes. The macOS job builds and tests the Swift package and tests daemon shutdown against a loopback server.

Keep `sudo` installs, System Settings permission grants, real-app and email checks, and signing and notarization on the interactive Mac. The separate Deploy workflow runs its own server checks before migrating and deploying the Worker.

### Server tests

Server tests go through the Worker: requests in, responses and sent emails out. The one exception is data lifecycle, meaning that a Departure physically deletes rows and that service-wide records survive where promised. Those checks may read D1 directly, because no public route should expose that data (#71).

### Android tests

- From the repo root, run `gradle -p android/core test` with JDK 17 or newer and Gradle 8.14.3. Seam B runs on the JVM with synthetic snapshots through the `PhoneProbe` and checks requests against the shared `contracts/` fixtures. It needs no Android SDK or emulator.
- Run `./android/build-app :app:assembleDebug :app:lintDebug` to build and check the adapter. The launcher uses `ANDROID_HOME` when set and `~/Android/Sdk` otherwise. Install SDK Platform 36 and its build tools for the app build. Run `./android/test-build-app` to check SDK selection with a stale Android environment variable.
- Verify setup and the adapter on a headless emulator against an isolated local Worker with faux Accounts and a mail stub. Run one emulator at a time and shut down the one you started. On ARM Linux, use the host emulator via `adb connect host.lima.internal:5581`, remove anything you installed, and leave the emulator running. The debug APK uses `http://127.0.0.1:8787`; use `adb reverse tcp:8787 tcp:<worker-port>` to reach the local Worker and remove the mapping after verification.
- Run `./android/test-enrollment-browsers` with a clean emulator to check the enrollment request against synthetic default, nondefault, and disabled browsers. Its cleanup failure test runs with `python3 android/test-emulator-cleanup.py`. On Phones with a screen lock, check-ins resume automatically after the first device unlock following reboot.
- Test Monitor checks with synthetic snapshots. Keep every screen capturable, including the Enrollment Code screen. Send real email and verify on a real Phone only where the ticket calls for human verification.

### Cloudflare

Run Wrangler through `scripts/wrangler`, never bare `wrangler`. It unsets the shell's `CLOUDFLARE_API_TOKEN`, which belongs to other tools and can't reach Workers or D1, so the `wrangler login` OAuth session is used. `server/package.json` scripts should call it too. The one exception is the Deploy workflow (`.github/workflows/deploy.yml`), which runs on GitHub with its own scoped token from the `CLOUDFLARE_DEPLOY_TOKEN` secret.

Merges to `main` that touch `server/` deploy automatically: the workflow runs the tests, applies D1 migrations, then deploys. Don't deploy by hand after a merge unless that workflow failed.

The Resend sending key lives in vaulted-agent as `RESEND_NIGHTLOCH_WORKER_API_KEY`, never in the repo. Set it as a Worker secret without printing it: `va bash -c './scripts/wrangler secret put RESEND_API_KEY <<< "$RESEND_NIGHTLOCH_WORKER_API_KEY"'`.

Provisioned: Worker `nightloch` on custom domain `app.nightloch.com`, and D1 database `nightloch` (`be12ee78-802f-4ffd-886e-eb53c60b7623`). Worker secrets: `HMAC_SECRET`, `RESEND_API_KEY`, `MONITORED_USER_EMAIL` and optionally `OPERATOR_EMAIL` (secrets, not `[vars]` entries, so real addresses stay out of the repo). `MONITORED_USER_EMAIL` only seeds Account #1's Monitored User address on first use; after that the Account is the source. `OPERATOR_EMAIL` receives Access Requests and falls back to Account #1's Monitored User.

## Agent skills

### Issue tracker

Issues and specs live as GitHub issues in this repo (`gh` CLI). See `docs/agents/issue-tracker.md`.

### Triage labels

Canonical five-role vocabulary, label strings unchanged (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout: one `GLOSSARY.md` + `docs/adr/` at the repo root. See `docs/agents/domain.md`.
