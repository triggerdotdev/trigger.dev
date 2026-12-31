---
"trigger.dev": patch
---

`MALLOC_ARENA_MAX`, `MALLOC_CONF` and other `MALLOC_*` environment variables work in deployed tasks again. Since 4.8.6 they were set too late to have any effect.
