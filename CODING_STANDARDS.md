# Coding standards

Use the [codebase-design skill](https://github.com/mattpocock/skills/blob/26fa27ad68141638ee4bc87a99b37dbca79a13da/skills/engineering/codebase-design/SKILL.md) when designing or reviewing modules. The installed copy lives at `.agents/skills/codebase-design/SKILL.md`.

Keep each interface small enough that callers and tests can use the same seam. Keep the rules that change together in one place.

For server changes, exercise the Worker through requests, responses, and outgoing email. See [AGENTS.md](AGENTS.md#server-tests) for the data lifecycle exception.
