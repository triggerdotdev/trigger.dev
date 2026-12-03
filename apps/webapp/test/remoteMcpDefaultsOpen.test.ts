import type { PrismaClient } from "@trigger.dev/database";
import { postgresTest } from "@internal/testcontainers";
import { describe, expect, vi } from "vitest";
import type * as DbServerModule from "~/db.server";

vi.setConfig({ testTimeout: 60_000 });

const db = vi.hoisted(() => {
  process.env.MCP_SERVER_ENABLED = "true";
  process.env.RATE_LIMIT_REDIS_HOST = "127.0.0.1";
  process.env.RATE_LIMIT_REDIS_PORT = "1";
  return { client: null as unknown as PrismaClient };
});

vi.mock("~/db.server", async (importOriginal) => {
  const actual = await importOriginal<typeof DbServerModule>();
  const client = new Proxy(
    {},
    {
      get(_target, prop) {
        const value = (db.client as any)[prop];
        return typeof value === "function" ? value.bind(db.client) : value;
      },
    }
  );
  return { ...actual, prisma: client, $replica: client };
});

import { featuresForUrl } from "~/features.server";
import { loader as metadataLoader } from "~/routes/[.well-known].oauth-authorization-server";
import { action as registerAction } from "~/routes/oauth.register";
import { globalFlagsRegistry } from "~/v3/globalFlagsRegistry.server";

function register() {
  return registerAction({
    request: new Request("https://app.example.com/oauth/register", {
      method: "POST",
      body: JSON.stringify({ redirect_uris: ["http://127.0.0.1:33418/"], client_name: "Test" }),
    }),
    params: {},
    context: {},
  });
}

describe("remote MCP production defaults", () => {
  postgresTest(
    "the global endpoints flag opens the surface and removing it closes it again",
    async ({ prisma }) => {
      db.client = prisma;
      const surface = async () => ({
        features: featuresForUrl(new URL("https://app.example.com/")).isMcpServerEnabled,
        metadata: (await metadataLoader()).status,
        register: (await register()).status,
      });

      await prisma.featureFlag.create({ data: { key: "hasRemoteMcpEndpoints", value: true } });
      await globalFlagsRegistry.reload();
      expect(await surface()).toEqual({ features: true, metadata: 200, register: 201 });

      await prisma.featureFlag.deleteMany({ where: { key: "hasRemoteMcpEndpoints" } });
      await globalFlagsRegistry.reload();
      expect(await surface()).toEqual({ features: false, metadata: 404, register: 404 });
    }
  );
});
