---
"@trigger.dev/core": patch
---

Webhook setup prompts now point agents that can run shell commands to `trigger.dev webhooks set-secret` and `generate-secret`, so the signing secret never enters the agent's context. The Stripe and GitHub prompts save the secret to `.env.local` without printing it and hand it to the provider's CLI on stdin, never on a command line.
