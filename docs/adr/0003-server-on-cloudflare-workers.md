# Server on Cloudflare Workers + D1, not the existing VPS

The server (receives Heartbeats and events, checks for Heartbeat Gaps, sends Alerts and the weekly Report through Resend) runs on Cloudflare Workers with Cron Triggers and a D1 database, at `app.nightloch.com`. The maintainer's other services live on an existing VPS as systemd units behind a reverse proxy, with secrets in encrypted files. That would have been the faster path, since a similar small mail-sending service already existed there to copy. Workers was chosen deliberately, to learn a new platform and because that learning keeps the project motivating. The Partner-owned Watchdog (see `docs/partner-watchdog-guide.md`) covers the server being down, so the platform's reliability isn't safety-critical.

## Consequences

- Don't "fix" this by moving it to the VPS to match conventions. The choice is intentional.
- Resend's API key is a Worker secret.
- Data lives in D1 (SQLite). Moving off means exporting with `wrangler d1 export` and porting the Cron logic.

## Per-Mac signing keys

Account #1's existing Mac still uses the `HMAC_SECRET` Worker secret so the installed agent keeps reporting. Each additional Mac has a separate signing key stored with its Mac and Account in D1. The Worker looks up the key by Mac ID. Signing keys stay out of config snapshots, Alerts, and the Dashboard.

## Account #1 cutover

Deploy applies the additive migrations while the previous Worker can still handle check-ins and scheduled work. Verify Account #1's Heartbeats, Dashboard and Alert delivery during the first hours of the rollout. Once the previous Worker has drained and you have finished verifying the rollout, retire the compatibility tables with `./scripts/wrangler d1 execute nightloch --remote --config server/wrangler.toml --file server/account-cutover.sql`. Retiring those tables ends the ability to roll back to the single-Account Worker.
