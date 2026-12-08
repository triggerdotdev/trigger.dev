---
area: webapp
type: breaking
---

Hosted webhooks, private connections, the dashboard agent, the internal API origin, the task event store, the realtime backend and the deploy build path now follow their environment variables only, and Query and the AI pages are always available. Organization and global overrides for these features no longer apply, so set `WEBHOOK_ENABLED`, `REALTIME_BACKEND_DEFAULT`, `EVENT_REPOSITORY_DEFAULT_STORE` and the others instead.
