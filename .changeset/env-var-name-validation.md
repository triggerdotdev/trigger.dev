---
"@trigger.dev/core": patch
---

Reject environment variable names containing characters other than letters, digits and underscores in the create/import request schemas, matching the dashboard rule. Previously the API accepted names like `TOKEN=abc` or `DB URL`, and a name containing `=` was split when passed to a run, so the task saw a different variable with a different value.
