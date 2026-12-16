import { beforeEach, describe, expect, vi } from "vitest";

const SECRET = "billing-service-secret-0123456789abcdef";

const db = vi.hoisted(() => ({ client: null as any }));
const env = vi.hoisted(() => ({
  SESSION_SECRET: "test-session-secret-for-billing-service-auth",
  ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef",
  BILLING_SERVICE_SECRET: undefined as string | undefined,
}));

vi.mock("~/db.server", () => ({
  get prisma() {
    return db.client;
  },
  get $replica() {
    return db.client;
  },
}));
vi.mock("~/env.server", async () => {
  const { withLegacyEncryptionKeyring } = await import("./helpers/encryptionEnv");
  return { env: withLegacyEncryptionKeyring(env) };
});
vi.mock("~/services/logger.server", () => ({
  logger: { debug: vi.fn(), error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));
vi.mock("~/services/rbac.server", () => ({
  rbac: { isUsingPlugin: async () => false, setTokenRole: async () => ({ ok: true }) },
}));

import { postgresTest } from "@internal/testcontainers";
import { requireBillingServiceRequest } from "~/services/billingServiceAuth.server";
import {
  createPersonalAccessToken,
  requireAdminApiRequest,
} from "~/services/personalAccessToken.server";

vi.setConfig({ testTimeout: 60_000 });

let userCounter = 0;

async function patFor(prisma: any, admin: boolean) {
  userCounter += 1;
  const user = await prisma.user.create({
    data: {
      email: `billing-service-auth-${userCounter}-${Date.now()}@example.com`,
      authenticationMethod: "MAGIC_LINK",
      admin,
    },
  });
  const pat = await createPersonalAccessToken({ name: "test", userId: user.id });
  return (pat as { token: string }).token;
}

function bearer(token: string) {
  return new Request("http://localhost/admin/api/v1/orgs/org_1/runs/enable", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
}

async function statusOf(guard: Promise<unknown>) {
  try {
    await guard;
    return 200;
  } catch (error) {
    if (error instanceof Response) return error.status;
    throw error;
  }
}

describe("billing service admin API auth", () => {
  beforeEach(() => {
    env.BILLING_SERVICE_SECRET = SECRET;
  });

  /** Catches: billing's calls failing once the secret is configured. */
  postgresTest("billing routes accept the billing service secret", async ({ prisma }) => {
    db.client = prisma;
    expect(await statusOf(requireBillingServiceRequest(bearer(SECRET)))).toBe(200);
  });

  /** Catches: an admin's PAT (or any user's) still unlocking the billing routes. */
  postgresTest("billing routes refuse personal access tokens", async ({ prisma }) => {
    db.client = prisma;
    const adminPat = await patFor(prisma, true);
    const userPat = await patFor(prisma, false);

    expect(await statusOf(requireBillingServiceRequest(bearer(adminPat)))).toBe(401);
    expect(await statusOf(requireBillingServiceRequest(bearer(userPat)))).toBe(401);
  });

  /** Catches: a near-match of the secret being accepted. */
  postgresTest("billing routes refuse a wrong secret", async ({ prisma }) => {
    db.client = prisma;
    expect(await statusOf(requireBillingServiceRequest(bearer(`${SECRET}x`)))).toBe(401);
  });

  /** Catches: installs without billing accepting a bearer value because no secret is configured. */
  postgresTest("the secret does nothing when it isn't configured", async ({ prisma }) => {
    db.client = prisma;
    env.BILLING_SERVICE_SECRET = undefined;
    expect(await statusOf(requireBillingServiceRequest(bearer(SECRET)))).toBe(401);
  });

  /** Catches: the billing secret working as an admin credential on the other admin routes. */
  postgresTest("other admin routes refuse the secret", async ({ prisma }) => {
    db.client = prisma;
    expect(
      await statusOf(requireAdminApiRequest(bearer(SECRET), { capability: "PLATFORM_OPS" }))
    ).toBe(401);
  });
});
