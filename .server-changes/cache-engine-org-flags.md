---
area: webapp
type: improvement
---

Reduce database load while runs wait on and resume from waitpoints. Changes to the waitpoint and checkpoint store flags take effect 15 seconds after they are saved, set by `RUN_ENGINE_STORE_FLAGS_GRACE_MS`.
