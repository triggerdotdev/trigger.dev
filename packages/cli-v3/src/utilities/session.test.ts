import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { forgetKnownUser, getKnownUser } from "./knownUser.js";
import { getProjectClient, isLoggedIn } from "./session.js";

afterEach(() => forgetKnownUser());

describe("isLoggedIn", () => {
  // Catches: a working stored login leaving analytics without the account and its server.
  it("remembers the user together with the server that answered", async () => {
    const result = await isLoggedIn("prod", {
      readProfile: () => ({ accessToken: "tr_pat_x", apiUrl: "https://api.trigger.dev" }),
      whoAmI: async () =>
        ({
          success: true,
          data: { userId: "user_1", email: "a@b.c", dashboardUrl: "https://cloud.trigger.dev" },
        }) as never,
    });

    expect(result.ok).toBe(true);
    expect(getKnownUser()).toEqual({ userId: "user_1", apiUrl: "https://api.trigger.dev" });
  });
});

type Seen = { method?: string; path: string; branch?: string };

async function withServer(
  status: number,
  run: (apiUrl: string, seen: Seen[]) => Promise<void>
): Promise<void> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    seen.push({
      method: req.method,
      path: req.url!,
      branch: req.headers["x-trigger-branch"] as string | undefined,
    });
    res.statusCode = status;
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify(
        status === 200
          ? { apiKey: "tr_prod_sk_scoped", name: "p", apiUrl: "http://api", projectId: "proj_1" }
          : { error: "Not Found" }
      )
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen);
  } finally {
    server.close();
  }
}

describe("getProjectClient with deployKey", () => {
  const base = { projectRef: "proj_ref", profile: "default", deployKey: true };

  // Catches: a logged-in deploy fetching the environment's root key instead of a deploy key.
  it("exchanges a login token for a deploy key on the target branch", async () => {
    await withServer(200, async (apiUrl, seen) => {
      const client = await getProjectClient({
        ...base,
        apiUrl,
        accessToken: "tr_pat_login",
        env: "preview",
        branch: "feature",
      });

      expect(seen).toEqual([
        { method: "POST", path: "/api/v1/projects/proj_ref/preview/deploy-key", branch: "feature" },
      ]);
      expect(client?.client.accessToken).toBe("tr_prod_sk_scoped");
      expect(client?.client.branch).toBe("feature");
    });
  });

  // Catches: a server without the exchange making the CLI fall back to the root key.
  it("fails instead of falling back to the root key", async () => {
    await withServer(404, async (apiUrl, seen) => {
      const client = await getProjectClient({
        ...base,
        apiUrl,
        accessToken: "tr_oat_login",
        env: "prod",
      });

      expect(client).toBeUndefined();
      expect(seen.map(({ path }) => path)).toEqual(["/api/v1/projects/proj_ref/prod/deploy-key"]);
    });
  });

  // Catches: an explicitly supplied environment key being swapped for another credential.
  it("uses an environment key as is", async () => {
    await withServer(200, async (apiUrl, seen) => {
      await getProjectClient({ ...base, apiUrl, accessToken: "tr_prod_root", env: "prod" });

      expect(seen).toEqual([
        { method: "GET", path: "/api/v1/projects/proj_ref/prod", branch: undefined },
      ]);
    });
  });
});
