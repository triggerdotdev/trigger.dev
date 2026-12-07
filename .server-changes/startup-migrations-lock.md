---
area: webapp
type: fix
---

Fix self-hosted installs with several webapp replicas failing to start, or getting stuck on a failed migration, when the replicas ran database migrations at the same time. Replicas now take turns, and migrations can also run as a separate job (a Helm chart option). A container that is told to stop during its startup migrations finishes the migration it is running before it exits, and a `DIRECT_URL` that goes through a pooler in transaction mode is reported in the log with how to fix it. See the self-hosting migrations guide.
