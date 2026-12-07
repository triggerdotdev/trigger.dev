---
"trigger.dev": patch
---

`trigger env` now uses your login or access token directly. Secret values are no longer returned by `trigger env`, including with an environment API key: `env get` refuses to print a secret, and `env pull` skips secrets. If the environment has secrets, `env pull` won't overwrite an existing file, so pull into a new one with `--output`.
