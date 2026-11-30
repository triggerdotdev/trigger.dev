---
"@trigger.dev/sdk": patch
"@trigger.dev/core": patch
---

`TriggerChatTransport` now renews its session token only through your `accessToken` callback, so make it return a freshly minted token from your server. The `publicAccessToken` option of `chat.writeTurnComplete` is deprecated and ignored.
