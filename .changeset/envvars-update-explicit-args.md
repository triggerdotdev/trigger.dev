---
"@trigger.dev/sdk": patch
---

Fix `envvars.update(projectRef, slug, name, params)`, which failed both inside and outside a task, and `envvars.list()` with no arguments inside a task.
