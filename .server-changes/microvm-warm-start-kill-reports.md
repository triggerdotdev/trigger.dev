---
area: supervisor
type: fix
---

A run that was killed after its worker was reused from an earlier run now fails with the real reason (out of memory or a kill) as soon as the kill happens, instead of waiting for the heartbeat timeout.
