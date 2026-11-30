---
"trigger.dev": patch
---

`trigger mcp --profile <name>` now takes precedence over the profile saved in the project's `.trigger/mcp.json`. Run traces are kept in memory and are no longer written to disk. `--log-file` now gets stricter ownership and file-type checks; if the file fails them or cannot be written, logging is skipped and the server keeps running.
