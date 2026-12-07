---
area: supervisor
type: improvement
---

The supervisor image now starts with `node /app/apps/supervisor/dist/index.js`, and the Docker Compose file uses that command. A compose file or manifest copied from an earlier release that starts it with `pnpm run --filter supervisor start` keeps working.
