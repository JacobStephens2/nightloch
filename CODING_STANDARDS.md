# Coding standards

Use the [codebase-design skill](.agents/skills/codebase-design/SKILL.md) when designing or reviewing modules. Keep each interface small enough that callers and tests can use the same seam. Keep the rules that change together in one place.

For server changes, exercise the Worker through requests, responses, and outgoing email. See [AGENTS.md](AGENTS.md#server-tests) for the data lifecycle exception.
