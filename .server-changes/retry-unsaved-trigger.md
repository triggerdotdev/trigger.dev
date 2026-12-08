---
area: webapp
type: fix
---

When run storage is briefly unavailable and a trigger was not saved, the API now answers 503 with `x-should-retry: true` instead of 500, so the SDK and other clients retry it safely.
