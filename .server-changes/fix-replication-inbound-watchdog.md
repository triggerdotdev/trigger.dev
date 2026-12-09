---
area: webapp
type: fix
---

Logical replication for the run feed now closes and reconnects a silently stalled PostgreSQL stream when no WAL data or keepalive arrives within `inboundIdleTimeoutMs` (default 90s).
