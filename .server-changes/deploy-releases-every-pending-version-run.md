---
area: webapp
type: fix
---

A deploy now releases every run waiting for its version. Before, the sweep could stop after its first batch, so runs pinned to an external deployment id waited up to an hour to start.
