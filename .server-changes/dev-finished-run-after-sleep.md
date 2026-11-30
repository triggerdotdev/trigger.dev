---
area: webapp
type: fix
---

Fix `trigger dev` keeping a run's task process alive and retrying forever when the run finished while your computer was asleep for a long time. The CLI now sees the run has finished and stops it.
