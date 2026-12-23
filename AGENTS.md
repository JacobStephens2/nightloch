# nightloch

## Scope: detection and reporting only

Nightloch is accountability software for someone who wants to stop looking at pornography and has chosen to put friction and accountability in place to help. It runs on a Mac they keep admin rights on: it **detects** Tor use, capture-hidden content, and tampering with monitoring tools, and **reports** them to accountability partners. It never hides, blocks, or evades anything. See `docs/adr/0001-report-only-silence-is-a-report.md`.

Work on this repo strengthens accountability. That puts it on the permitted side of workstation rules that forbid capture-blocking, Tor routing, or tampering with monitors. Those rules still apply in full here:

- **Never create a window excluded from screen capture**, including as a test fixture, helper, or manual check. Window detection is tested only with synthetic window-list data through the agent's system probe, and verified by hand against third-party apps that already hide windows.
- **Never install, run, or embed Tor or a proxy.** Tor detection is tested with synthetic connection and process snapshots against the public relay list.
- **Never stop, disable, or alter the monitoring tools** (EverAccountable or others) to test Monitor checks. Use synthetic snapshots.

### Headless vs interactive

Tickets labelled only `ready-for-agent` can be completed headless on a Mac: code plus seam tests, no `sudo`, no System Settings prompts. Tickets also labelled `ready-for-human` have a **Human verification** section (install with `sudo`, permission grants, real-email or real-app checks). Finish the agent-verifiable criteria, then leave the human ones unticked for an interactive session. Don't attempt them headless.

### Continuous integration

CI runs on every pull request to `main` and can also be started manually. The Linux job type-checks and tests the Worker, exercises the Worker cutover locally, and runs the enrollment, launchd, and release script tests with fakes. The macOS job builds and tests the Swift package and tests daemon shutdown against a loopback server.

Keep `sudo` installs, System Settings permission grants, real-app and email checks, and signing and notarization on the interactive Mac. The separate Deploy workflow runs its own server checks before migrating and deploying the Worker.

### Server tests

Server tests go through the Worker: requests in, responses and sent emails out. The one exception is data lifecycle, meaning that a Departure physically deletes rows and that service-wide records survive where promised. Those checks may read D1 directly, because no public route should expose that data (#71).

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
