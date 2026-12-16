---
"@trigger.dev/sdk": patch
"@trigger.dev/core": patch
---

Preview: keep a sandbox running and send it commands. Define a sandbox with `sandboxes.define()`, start one with `sandboxes.create()`, then run shell commands, read and write files, and call your own typed commands on the same machine until you stop it. Output streams back while a command runs, and an idle sandbox suspends until the next call.

```ts
import { sandboxes } from "@trigger.dev/sdk/preview";

export const devbox = sandboxes.define({
  id: "devbox",
  sandbox: { network: { allow: ["github.com"] } },
  onBoot: async ({ payload }: { payload: { repo: string } }) => {
    // clone the repo, install dependencies
    return { cwd: "/tmp/repo" };
  },
});

const box = await sandboxes.create(devbox, { repo: "acme/web" });
const result = await box.exec("npm test", { onStdout: (chunk) => process.stdout.write(chunk) });
await box.stop();
```

Sending commands to a sandbox needs a secret key, or a public token with the new `write:sandboxes` scope for that sandbox and `read:runs` for its run.
