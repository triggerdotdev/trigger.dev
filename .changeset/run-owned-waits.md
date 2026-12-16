---
"@trigger.dev/sdk": patch
---

Sandbox tasks with `scopes: "basic"` can now use `wait.createToken()` and `wait.forToken()` without access to other runs' waitpoints. Redeploy to pick up the new scope. The sandbox can complete its own tokens, so don't use them as proof of independent approval.
