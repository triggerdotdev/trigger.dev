---
"@trigger.dev/core": patch
"@trigger.dev/sdk": patch
---

`webhooks.constructEvent` now accepts `alert.raised` webhooks, such as those sent by Limits alerts. Previously it threw a `WebhookError` for them.
