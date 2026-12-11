# Partner Watchdog Setup Guide (Healthchecks.io)

This guide is for the primary **Partner**. Setting up a **Watchdog** takes about 5 minutes in a web browser — no terminal or command line needed.

## Why this exists

Nightloch sends Heartbeats every minute from the Mac to its server. If the server itself is stopped or its email sender is turned off, the server can't tell you. Your **Watchdog** runs in *your own* Healthchecks.io account: the Mac pings it directly every minute, and Healthchecks.io emails you if those pings stop.

## Plan details (checked against Healthchecks.io)

- **Plan:** Hobbyist — **$0 / month** (free)
- **Allowance:** up to **20 checks**, **100 log entries per check**, free email notifications.

## Setup steps

1. **Create your account**
   - Visit `https://healthchecks.io` and click **Sign Up** (select the free **Hobbyist** plan).
   - Confirm your email address.

2. **Create one Check with a neutral name**
   - Click **Add Check**.
   - Set **Name** to something neutral that won't reveal anything sensitive on a lock screen (for example: `Mac Backup Ping` or `Laptop Sync Check`).
   - Set **Schedule**:
     - **Period:** `2 minutes`
     - **Grace Time:** `10 minutes`
   - Save the check.

3. **Configure email notifications**
   - Open **Integrations** (or **Notification Methods**) in your Healthchecks.io project.
   - Make sure **Email** is enabled and points to your email address (you can optionally add up to 2 additional Partners as team members on the free Hobbyist plan so they receive the same alert emails).

4. **Send the Ping URL to the Monitored User**
   - On your check's page, copy the **Ping URL** (it looks like `https://hc-ping.com/<uuid>`).
   - Send that Ping URL to the Monitored User so they can set `NIGHTLOCH_WATCHDOG_URL` when installing Nightloch.

5. **Ongoing check-in: glance at the ping log occasionally**
   - Once or twice a week, open the check in Healthchecks.io and glance at the **Log** (the last 100 pings show the timestamp and **source IP address**).
   - A steady residential/work IP is expected; a sudden switch to an unfamiliar cloud/datacenter IP could mean pings are being sent from somewhere other than the Mac.
