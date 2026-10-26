# Tamper-evident against impulse, not against forgery

The Monitored User holds every secret on the Mac, including the Watchdog ping URL and the server's heartbeat key, and has sudo. A premeditated forgery, such as a fake agent elsewhere that keeps sending Heartbeats and Watchdog pings, therefore can't be prevented or reliably detected. We design so that every evasion requires a deliberate, multi-step act that leaves a trace, and we list premeditated forgery as a Blind Spot instead of claiming to stop it. The lapse this project exists for happens over one evening, so the goal is to put a conscious decision in front of every step of it.

## Considered Options

- **Device attestation** (App Attest/DeviceCheck, a key held in the Secure Enclave). Rejected for now: it's a lot of work, and root can still feed false observations into the real, attested agent.

## Consequences

- Cheap tripwires make forgery more awkward. Heartbeats carry the Mac's hardware serial and uptime. The Partner's setup guide asks them to glance at the Watchdog's ping log (source IPs) now and then.
- The weekly Report's Blind Spots include "a deliberately forged agent".
