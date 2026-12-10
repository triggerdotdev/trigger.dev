---
area: webapp
type: fix
---

Reject session keys that start with `session_` when a session is created from the playground or a webhook, and stop a stored `session_…` externalId from sharing another session's streams or authorizing that session's tokens.
