---
"trigger.dev": patch
---

The `tasks trigger`, `webhooks set-secret`, and `webhooks generate-secret` commands now use your login token directly instead of fetching an environment secret key. The API checks the task, webhook, and run permissions for the selected environment and branch.
