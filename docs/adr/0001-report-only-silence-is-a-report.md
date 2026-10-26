# Report-only, and silence is a report

The monitored user keeps sudo/admin on the Mac, so anything the tool blocks or locks can be removed by that same user. Every vendor surveyed admits this (see `docs/research/existing-solutions.md`). We decided the tool never blocks, kills, or prevents anything. It only observes and tells the Partners. Because the agent itself can be stopped, deleted, or cut off from the network, the server expects a regular Heartbeat, and a Heartbeat Gap while the Mac is awake is an Alert, the same as a detection.

## Considered Options

- **Block where possible** (kill Tor processes, drop relay connections). Rejected: it turns accountability into a puzzle for an admin to solve, and once the puzzle is solved the tool also looks defeated. Reporting puts the cost on the relationship.
- **Report Heartbeat Gaps only in the periodic Report.** Rejected: a lapse happens within one evening, so a weekly digest arrives too late. EverAccountable's published silent-device threshold is 21 days.

## Consequences

- Network observation must always let traffic through. A content filter, if we use one, is configured to pass every flow.
- Tampering doesn't need to be detected locally. Uninstalling, revoking permissions, or killing the agent either shows up in the next Heartbeat or causes a Heartbeat Gap.
- The server has to tell sleep and shutdown apart from tampering, or Partners will learn to ignore Heartbeat Gap Alerts.
