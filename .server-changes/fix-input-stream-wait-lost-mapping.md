---
area: webapp
type: fix
---

Fix a race where cleanup after an input stream send could remove the registration for the run's next `.wait()`, leaving that wait asleep after data was sent.
