---
"trigger.dev": patch
---

`trigger deploy` no longer fetches the environment's secret key when you are logged in or use a personal or organization access token. It now gets a deploy-only key for the target environment or Preview branch that expires within two hours, and uses it for the whole deploy. Deploys with an environment API key in `TRIGGER_ACCESS_TOKEN` are unchanged. Needs a server that supports deploy keys.
