---
"@trigger.dev/sdk": patch
"@trigger.dev/core": patch
---

`TriggerChatTransport` now renews its session token only through your `accessToken` callback, including when a long-running subscription reconnects. If `accessToken` returns a fixed token (for example a watch token in `watch: true` mode), mint a fresh one on your server instead, or the viewer stops when that token expires; to let another client send messages, give it a read and write session token from your server.

```ts
const transport = new TriggerChatTransport({
  task: "my-chat",
  watch: true,
  accessToken: ({ chatId }) => mintWatchToken(chatId), // calls chat.createWatchToken on your server
  sessions: { [chatId]: { publicAccessToken: await mintWatchToken(chatId) } },
});
```

`chat.writeTurnComplete({ publicAccessToken })` and the token argument of `writeTurnCompleteRecord` are deprecated and ignored. Custom clients of the session protocol should renew their token from their own server too, not from the stream.
