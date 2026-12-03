---
"trigger.dev": patch
---

`dev`, `dev archive`, `env`, `runs`, `tasks trigger`, `webhooks secret` and `report` now accept an environment API key in `TRIGGER_ACCESS_TOKEN`, so they can run without a personal login. Use a key with no restrictions from a Development environment for `dev --branch` and `dev archive`.
