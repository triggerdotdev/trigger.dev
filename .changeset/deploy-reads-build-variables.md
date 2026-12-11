---
"trigger.dev": patch
---

`trigger deploy` now reads only the environment variables that are available in builds, and falls back to all variables on servers that do not support this yet. If the variables cannot be read, the deploy stops with the server's error instead of building without them. Variables from `syncEnvVars` no longer overwrite existing variables that are not available in builds, and the deploy prints how many it skipped with a link to the deployment.
