---
area: webapp
type: improvement
---

The self-hosted webapp and supervisor images no longer contain a Node.js package manager: npm, npx, corepack, yarn and pnpm are gone. The database migration commands and the supervisor start command that earlier releases ran through pnpm keep working. Anything else you run with a package manager inside these containers, or in an image built on top of them, needs another way: see "No package manager in the images" in the self-hosting webapp image guide.
