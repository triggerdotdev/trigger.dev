---
paths:
  - "packages/**"
---

# Public Package Rules

- Changes to `packages/` ship to users, but only user-facing ones get a changeset, and the default is none. Follow "Changesets and Server Changes" in AGENTS.md.
- `@trigger.dev/core`: **Never import the root**. Always use subpath imports (e.g., `@trigger.dev/core/v3`).
- Do NOT update `rules/` or `.claude/skills/trigger-dev-tasks/` unless explicitly asked. These are maintained in separate dedicated passes.
- Test changes using the `hello-world` project in the [`triggerdotdev/references`](https://github.com/triggerdotdev/references) repo.
