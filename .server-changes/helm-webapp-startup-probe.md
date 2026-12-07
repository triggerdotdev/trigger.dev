---
area: webapp
type: improvement
---

The Helm chart now turns on the webapp's startup probe by default and gives a pod 30 minutes to start, so a pod that is still running database migrations is no longer restarted part way. If you set `webapp.startupProbe` values yourself, check they leave room for your longest migration.
