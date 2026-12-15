# A hosted service for people the Operator knows, with the code kept public

Nightloch ran for one Monitored User, on a server that knew only them. Others want to use it, and it may become something to sell. The competitor research (docs/research/competitors.md) found no other product that reports Tor, Capture-Hidden Content or a Partner-held Watchdog, and every competitor is closed source and vendor-hosted.

We decided:

- Nightloch becomes one hosted service at app.nightloch.com, run by the **Operator**, with every Account's data kept apart in one database. It's free for now, for people the Operator knows personally, and built so billing can be added later.
- Accounts are by invitation only. Anyone can send an Access Request from nightloch.com; the Operator approves it and the person gets a sign-in link. There's no open sign-up.
- Each Account belongs to its Monitored User, who installs Nightloch and invites their own Partners (ADR 0005). A Partner has no Account of their own.
- The Operator sees only support details for other Accounts. nightloch.com says plainly that the Operator could read the database and has chosen not to build a way to.
- The repo stays public. For software that watches someone's Mac, Partners being able to read exactly what it does is part of why it can be trusted. If it's sold, what's sold is the hosted service.
- Which detectors are Dashboard-Only (ADR 0004) stays one service-wide setting the Operator controls, so no Monitored User can quietly turn off their own Alerts.
- The Partner's Watchdog stays, optional, offered with each Invitation. It's what protects Partners if the Operator is the weak point.

## Considered Options

- **A separate server per Monitored User.** Quickest for the first person, but every copy needs its own updates, Cloudflare's free plan allows only 5 scheduled jobs, and it's a dead end for a business.
- **Self-hosting only.** Each Monitored User would set up Cloudflare and an email provider themselves, which most won't do.
- **A private repo sold as a closed service.** Rejected: it gives up the trust that open code earns, and the code was already public.
