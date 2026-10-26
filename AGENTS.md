# nightloch

## Scope: detection and reporting only

Nightloch is accountability software. It helps a person in recovery stay accountable on a Mac they keep admin rights on: it **detects** Tor use, capture-hidden content, and tampering with monitoring tools, and **reports** them to accountability partners. It never hides, blocks, or evades anything. See `docs/adr/0001-report-only-silence-is-a-report.md`.

Work on this repo strengthens accountability. That puts it on the permitted side of workstation rules that forbid capture-blocking, Tor routing, or tampering with monitors. Those rules still apply in full here:

- **Never create a window excluded from screen capture**, including as a test fixture, helper, or manual check. Window detection is tested only with synthetic window-list data through the agent's system probe, and verified by hand against third-party apps that already hide windows.
- **Never install, run, or embed Tor or a proxy.** Tor detection is tested with synthetic connection and process snapshots against the public relay list.
- **Never stop, disable, or alter the monitoring tools** (EverAccountable or others) to test Monitor checks. Use synthetic snapshots.

### Headless vs interactive

Tickets labelled only `ready-for-agent` can be completed headless on a Mac: code plus seam tests, no `sudo`, no System Settings prompts. Tickets also labelled `ready-for-human` have a **Human verification** section (install with `sudo`, permission grants, real-email or real-app checks). Finish the agent-verifiable criteria, then leave the human ones unticked for an interactive session. Don't attempt them headless.

## Agent skills

### Issue tracker

Issues and specs live as GitHub issues in this repo (`gh` CLI). See `docs/agents/issue-tracker.md`.

### Triage labels

Canonical five-role vocabulary, label strings unchanged (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout: one `GLOSSARY.md` + `docs/adr/` at the repo root. See `docs/agents/domain.md`.
