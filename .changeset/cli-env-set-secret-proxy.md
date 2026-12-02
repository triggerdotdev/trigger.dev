---
"trigger.dev": patch
"@trigger.dev/core": patch
---

Add Secret Proxy support to `trigger env set`. Pass `--secret-proxy` with `--allowed-domain` to store a value that tasks only get as a placeholder, and `--allowed-header` to choose the request headers it can be sent in. Leave out the value to move an existing variable into Secret Proxy or change its policy.
