/**
 * Why the admin gate refused a grant holder goes to the server log only. The caller gets the same
 * generic 403 whatever the reason, so a token holder can't use the answer to learn which part of
 * their grant or binding is wrong.
 */
import type { StaffAccessController } from "@trigger.dev/plugins";
import type * as StaffAccessServer from "~/services/staffAccess.server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const ENCRYPTION_KEY = "12345678901234567890123456789012";
const TOKEN = `tr_pat_${"a1b2c3d4e5".repeat(4)}`;

const fake = vi.hoisted(() => ({
  row: undefined as unknown,
  controller: undefined as unknown,
}));

vi.mock("~/db.server", () => {
  const db = {
    personalAccessToken: {
      findFirst: async () => fake.row,
      updateMany: async () => ({ count: 1 }),
    },
    user: {
      findFirst: async () => ({ id: "user_staff", email: "staff@example.com", admin: false }),
    },
  };
  return { prisma: db, $replica: db, sqlDatabaseSchema: undefined };
});
vi.mock("~/env.server", async () => {
  const { withLegacyEncryptionKeyring } = await import("./helpers/encryptionEnv");
  return {
    env: withLegacyEncryptionKeyring({
      SESSION_SECRET: "test-session-secret-for-staff-refusal-log",
      ENCRYPTION_KEY,
      ADMIN_API_ENABLED: true,
    }),
  };
});
vi.mock("~/services/logger.server", () => ({
  logger: { debug: vi.fn(), error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));
vi.mock("~/services/mfa/mfaRequirement.server", () => ({
  isMfaSetupRequired: async () => false,
  mfaSetupRequiredMessage: () => "",
}));
// The real decision and the real log line, with a plugin that refuses as the test says.
vi.mock("~/services/staffAccess.server", async () => {
  const actual = await vi.importActual<typeof StaffAccessServer>("~/services/staffAccess.server");
  const { decideStaffAccess } = await import("~/services/staffAccessDecision");
  const { logger } = await import("~/services/logger.server");
  return {
    logStaffRefusal: actual.logStaffRefusal,
    staffTokenAccess: (
      owner: { id: string; admin: boolean },
      tokenId: string,
      organizationId: string | null,
      capability: never
    ) =>
      decideStaffAccess({
        realUser: owner,
        organizationId,
        capability,
        tokenId,
        controller: async () => fake.controller as StaffAccessController,
        logError: (message, fields) => logger.error(message, fields),
        timeoutMs: 50,
      }),
  };
});

const { encryptToken, hashToken } = await import("~/utils/tokens.server");
const { env } = await import("~/env.server");
const { logger } = await import("~/services/logger.server");
const { authenticateAdminRequest, requireAdminApiRequest } =
  await import("~/services/personalAccessToken.server");

function request() {
  return new Request("http://localhost/admin/api/v1/queue-metrics", {
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
}

function controller(checkToken: StaffAccessController["checkToken"]): StaffAccessController {
  return { checkToken } as StaffAccessController;
}

/** What the caller can see: the result's message and the thrown response's body. */
async function callerSees(status: 403 | 503): Promise<string> {
  const result = await authenticateAdminRequest(request(), { capability: "PLATFORM_OPS" });
  expect(result).toMatchObject({ ok: false, status });
  const thrown = await requireAdminApiRequest(request(), { capability: "PLATFORM_OPS" }).then(
    () => undefined,
    (e: unknown) => e
  );
  expect(thrown).toBeInstanceOf(Response);
  const response = thrown as Response;
  expect(response.status).toBe(status);
  expect(response.headers.get("Retry-After")).toBe(status === 503 ? "5" : null);
  return `${result.ok ? "" : result.message}\n${await response.text()}`;
}

beforeEach(() => {
  vi.mocked(logger.info).mockClear();
  fake.row = {
    id: "pat_bound",
    userId: "user_staff",
    hashedToken: hashToken(TOKEN),
    encryptedToken: encryptToken(TOKEN, env.ENCRYPTION_KEYRING),
    revokedAt: null,
    expiresAt: null,
    lastAccessedAt: new Date(),
    createdAt: new Date(),
  };
});

describe("staff refusal reasons", () => {
  // Catches: a plugin outage answered as a refusal, which a client reads as "no grant".
  it.each([
    [
      "the plugin's reason",
      controller(async () => ({ allowed: false, reason: "token_not_bound" })),
      "token_not_bound",
      403,
      "You must be an admin to perform this action",
    ],
    [
      "a plugin error",
      controller(async () => {
        throw new Error("grant table unreachable");
      }),
      "plugin_error",
      503,
      "Staff access is unavailable. Try again.",
    ],
    [
      "a plugin timeout",
      controller(() => new Promise(() => {})),
      "plugin_timeout",
      503,
      "Staff access is unavailable. Try again.",
    ],
  ] as const)("logs %s and never returns it", async (_name, plugin, reason, status, message) => {
    fake.controller = plugin;
    const seen = await callerSees(status);

    expect(seen).toContain(message);
    expect(seen).not.toContain(reason);
    expect(seen).not.toContain("grant table unreachable");
    expect(logger.info).toHaveBeenCalledWith(
      "Staff access refused",
      expect.objectContaining({
        userId: "user_staff",
        tokenId: "pat_bound",
        path: "/admin/api/v1/queue-metrics",
        capability: "PLATFORM_OPS",
        reason,
      })
    );
  });
});
