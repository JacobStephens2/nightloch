# A free hosted beta with limited self-service signup

The Operator used to approve every Account for people they knew personally (ADR 0006). Nightloch now accepts ten self-service Accounts in any rolling seven days so people can get started independently while the Operator can still support them. The beta is free without a card or expiry, and we will revisit pricing after ten new Monitored Users enroll a Device.

## How people join

- Confirming an emailed link creates an Account if a place is available. Requesting a link alone reserves nothing. The Operator can still approve Access Requests separately when the limit is reached.
- Accepting an Invitation makes someone a Partner on that Account (ADR 0005). The same person can separately sign up as a Monitored User on their own Account with the same email.
- A new Account can invite Partners immediately. It still needs an active Partner before enrolling a Device (ADR 0008).

## Hosting decisions carried forward from ADR 0006

- Nightloch runs at app.nightloch.com with each Account's data kept apart in one database.
- The Operator sees only support details for other Accounts. nightloch.com says plainly that the Operator could read the database and has chosen not to build a way to.
- The repo stays public. For software that watches someone's Mac, Partners being able to read exactly what it does is part of why it can be trusted. If it's sold, what's sold is the hosted service.
- Which detectors are Dashboard-Only (ADR 0004) stays one service-wide setting the Operator controls, so no Monitored User can quietly turn off their own Alerts.
- The Partner's Watchdog stays, optional, offered with each Invitation. It's what protects Partners if the Operator is the weak point.

## Considered Options

- **A separate server per Monitored User.** Quickest for the first person, but every copy needs its own updates, Cloudflare's free plan allows only 5 scheduled jobs, and it's a dead end for a business.
- **Self-hosting only.** Each Monitored User would set up Cloudflare and an email provider themselves, which most won't do.
- **A private repo sold as a closed service.** Rejected: it gives up the trust that open code earns, and the code was already public.
