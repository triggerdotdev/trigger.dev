import { describe, expect, it, vi } from "vitest";

// The MFA prompt in a Support Access session names the org asking. It names only an org the
// session may open, so a crafted return path can't reveal another org's title.

vi.mock("~/env.server", async () => {
  const { withLegacyEncryptionKeyring } = await import("./helpers/encryptionEnv");
  return { env: withLegacyEncryptionKeyring({ SESSION_SECRET: "test-session-secret" }) };
});
vi.mock("~/db.server", () => ({
  prisma: {
    user: { findFirst: async () => ({ mfaEnabledAt: new Date() }) },
    organization: {
      findFirst: async ({ where }: { where: { slug: string } }) => ({
        title: `Title of ${where.slug}`,
      }),
    },
  },
  $replica: {},
}));
vi.mock("~/services/session.server", () => ({
  requireUserId: async () => "member_1",
  getImpersonatorUserId: async () => "staff_1",
}));
vi.mock("~/services/impersonation.server", () => ({
  getSupportAccessOrgSlugs: async () => ["acme"],
}));

import { loader } from "~/routes/mfa.verify/route";

async function titleFor(redirectTo: string) {
  const response = await loader({
    request: new Request(
      `http://localhost/mfa/verify?redirectTo=${encodeURIComponent(redirectTo)}`
    ),
    params: {},
    context: {},
  });
  return ((await response.json()) as { organizationTitle: string | null }).organizationTitle;
}

describe("MFA prompt in a Support Access session", () => {
  // Catches: the prompt naming an org outside the session from its return path.
  it("names the session's org and no other", async () => {
    expect(await titleFor("/orgs/acme/projects")).toBe("Title of acme");
    expect(await titleFor("/orgs/other-org/projects")).toBeNull();
  });
});
