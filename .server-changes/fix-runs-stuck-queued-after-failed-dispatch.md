---
area: webapp
type: fix
---

Fix runs that could stay queued indefinitely, and block other runs in the same queue, when handing them to a worker failed partway.
