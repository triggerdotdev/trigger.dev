---
"@trigger.dev/core": patch
---

Clamp `retry.delay` to zero when a user-supplied `retryAt` date is in the past or clock skew produces a negative value. A negative delay caused the run-engine to skip warm-start re-queuing and fall back to an immediate retry attempt regardless of the configured `retryWarmStartThresholdMs`.
