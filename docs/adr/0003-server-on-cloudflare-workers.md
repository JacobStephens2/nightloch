# Server on Cloudflare Workers + D1, not the existing VPS

The server (receives Heartbeats and events, checks for Heartbeat Gaps, sends Alerts and the weekly Report through Resend) runs on Cloudflare Workers with Cron Triggers and a D1 database, at `app.nightloch.com`. The maintainer's other services live on an existing VPS as systemd units behind a reverse proxy, with secrets in encrypted files. That would have been the faster path, since a similar small mail-sending service already existed there to copy. Workers was chosen deliberately, to learn a new platform and because that learning keeps the project motivating. The Partner-owned Watchdog (see `docs/partner-watchdog-guide.md`) covers the server being down, so the platform's reliability isn't safety-critical.

## Consequences

- Don't "fix" this by moving it to the VPS to match conventions. The choice is intentional.
- Secrets (Resend API key, the agent's HMAC key) are Worker secrets, not encrypted files on a VPS.
- Data lives in D1 (SQLite). Moving off means exporting with `wrangler d1 export` and porting the Cron logic.
