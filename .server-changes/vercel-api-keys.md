---
area: webapp
type: breaking
---

The Vercel integration no longer sets or replaces `TRIGGER_SECRET_KEY`. Existing values stay in place. When you connect an app, rotate a key or change the Staging mapping, set a scoped API key in the matching Vercel environment and redeploy.
