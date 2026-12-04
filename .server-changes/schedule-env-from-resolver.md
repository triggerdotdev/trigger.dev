---
area: webapp
type: improvement
---

Scheduled task fires read their environment from the cached control-plane lookup instead of loading the environment, project, organization and member rows from the primary database each time.
