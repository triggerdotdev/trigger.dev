---
"@trigger.dev/core": patch
---

Treat a zero TTL written as a duration string (`ttl: "0s"`, `ttl: "0m"`) the same as `ttl: 0`, so it opts out of the TTL instead of expiring the run immediately.
