/**
 * At the admin gate, an environment API key and a delegated user-actor token never
 * authenticate there, on any admin API route, before the route's capability or the database is
 * even consulted. Bound and unbound personal access tokens are covered route by route in
 * adminRouteCapabilities.test.ts, and CLI login and MCP tokens in the plugin's integration tests.
 */
import { signUserActorToken } from "@trigger.dev/rbac";
import { describe, expect, it, vi } from "vitest";

const SESSION_SECRET = "test-session-secret-for-admin-token-kinds";

const touched = vi.hoisted(() => ({ count: 0 }));

vi.mock("~/db.server", () => {
  const proxy = new Proxy(
    {},
    {
      get: () => {
        touched.count++;
        throw new Error("the admin gate read the database for a token that can't authenticate");
      },
    }
  );
  return { prisma: proxy, $replica: proxy, sqlDatabaseSchema: undefined };
});
vi.mock("~/env.server", async () => {
  const { withLegacyEncryptionKeyring } = await import("./helpers/encryptionEnv");
  return {
    env: withLegacyEncryptionKeyring({
      SESSION_SECRET,
      ENCRYPTION_KEY: "12345678901234567890123456789012",
      ADMIN_API_ENABLED: true,
    }),
  };
});
vi.mock("~/services/logger.server", () => ({
  logger: { debug: vi.fn(), error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));
const staffTokenAccess = vi.hoisted(() => vi.fn());
vi.mock("~/services/staffAccess.server", () => ({ staffTokenAccess }));

const { authenticateAdminRequest } = await import("~/services/personalAccessToken.server");

const ACCESS = [
  { capability: "PLATFORM_OPS" },
  { capability: "BACK_OFFICE_EDIT", organizationId: "org_a" },
  { adminOnly: "no grant may call this route" },
] as const;

function request(token: string) {
  return new Request("http://localhost/admin/api/v1/queue-metrics", {
    headers: { Authorization: `Bearer ${token}` },
  });
}

describe("admin gate token kinds", () => {
  it("refuses API keys and user-actor tokens on every kind of route", async () => {
    const userActor = await signUserActorToken(SESSION_SECRET, {
      userId: "staff",
      client: "dashboard-agent",
      environmentId: "env_a",
      cap: ["read:runs"],
    });
    for (const token of [
      "tr_dev_abcdefghijklmnopqrst",
      "tr_prod_abcdefghijklmnopqrst",
      userActor,
    ]) {
      for (const access of ACCESS) {
        const result = await authenticateAdminRequest(request(token), access as never);
        expect(result, token.slice(0, 8)).toMatchObject({ ok: false, status: 401 });
      }
    }
    expect(touched.count).toBe(0);
    expect(staffTokenAccess).not.toHaveBeenCalled();
  });
});
