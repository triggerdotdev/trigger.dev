---
"trigger.dev": patch
---

With `processKeepAlive` on, a new process that replaces one that suspended now imports the init file and the last run's task file while the machine waits, so the next run of that task starts without the import. Set `TRIGGER_PRELOAD_DISABLED=1` in your environment to turn it off.
