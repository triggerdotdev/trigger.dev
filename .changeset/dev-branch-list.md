---
"trigger.dev": patch
"@trigger.dev/core": patch
---

Add `trigger.dev dev list` to list your active dev branches, with when each was last used and whether a dev CLI is connected. Use `--json` to script cleanup with `trigger.dev dev archive --branch <name>`. `GET /api/v1/projects/{ref}/branches?env=development` returns the same list.
