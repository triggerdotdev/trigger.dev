---
"@trigger.dev/sdk": patch
---

On a Head Start first turn, `chat.agent` now asks the user before running a tool that needs approval, instead of running it as soon as the agent takes over. Redeploy the agent to get the fix; the route needs no change. If `run` calls `streamText` again with the handed-over messages and a tool that needs approval, that call now throws: pass the first call's response messages instead.
