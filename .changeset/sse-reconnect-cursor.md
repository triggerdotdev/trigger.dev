---
"@trigger.dev/core": patch
---

Realtime stream readers no longer skip records when a connection drops partway through a batch. This affected `streams.read()`, session `.out` readers and chat transports: after the automatic reconnect, the reader resumed past records it had received but not yet delivered.
