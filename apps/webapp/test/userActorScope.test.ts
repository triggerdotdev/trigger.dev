import { describe, expect, it, vi } from "vitest";

const ENV_A = { id: "env_aaaa", organizationId: "org_1234", projectId: "proj_1234" };
const ENV_B = { id: "env_bbbb", organizationId: "org_1234", projectId: "proj_1234" };

vi.mock("~/db.server", () => ({
  prisma: {},
  $replica: {
    runtimeEnvironment: {
      findFirst: async ({ where }: { where: { id: string } }) =>
        [ENV_A, ENV_B].find((env) => env.id === where.id) ?? null,
    },
  },
}));

vi.mock("~/services/auditLogs/auditContext.server", () => ({
  notePersonalAccessTokenAuthentication: vi.fn(),
}));
vi.mock("~/services/personalAccessToken.server", () => ({
  personalAccessTokenAuthFailureBody: vi.fn(),
}));
vi.mock("~/services/rbac.server", () => ({ rbac: {} }));

import { assertUserActorScope } from "~/services/userActorEnvironment.server";

const USER_ID = "usr_member";
const envToken = { userId: USER_ID, client: "mcp", environmentId: ENV_A.id };
const projectScope = { organizationId: ENV_A.organizationId, projectId: ENV_A.projectId };

async function outcome(call: () => Promise<void>) {
  try {
    await call();
    return { status: 200 };
  } catch (error) {
    if (!(error instanceof Response)) throw error;
    return { status: error.status, body: await error.json() };
  }
}

describe("assertUserActorScope", () => {
  it("refuses an environment-scoped token on a project-only route", async () => {
    const result = await outcome(() => assertUserActorScope(envToken, projectScope));

    expect(result.status).toBe(403);
    expect(result.body).toMatchObject({
      code: "forbidden_environment",
      error: "This token is scoped to an environment this route doesn't name.",
    });
  });

  it("refuses it on an organization-only route", async () => {
    const result = await outcome(() =>
      assertUserActorScope(envToken, { organizationId: ENV_A.organizationId })
    );

    expect(result.status).toBe(403);
  });

  it("allows it when the route binds the token's environment itself", async () => {
    const result = await outcome(() =>
      assertUserActorScope(envToken, projectScope, { bindsTokenEnvironment: true })
    );

    expect(result.status).toBe(200);
  });

  it("still refuses a bound route in another project", async () => {
    const result = await outcome(() =>
      assertUserActorScope(
        envToken,
        { organizationId: ENV_A.organizationId, projectId: "proj_other" },
        { bindsTokenEnvironment: true }
      )
    );

    expect(result.status).toBe(403);
    expect(result.body).toMatchObject({ error: "This token isn't scoped to that project." });
  });

  it("leaves a token without an environment claim unaffected", async () => {
    const result = await outcome(() =>
      assertUserActorScope({ userId: USER_ID, client: "mcp" }, projectScope)
    );

    expect(result.status).toBe(200);
  });

  it("checks an environment route against the claim, as before", async () => {
    const same = await outcome(() =>
      assertUserActorScope(envToken, { ...projectScope, environmentId: ENV_A.id })
    );
    const other = await outcome(() =>
      assertUserActorScope(envToken, { ...projectScope, environmentId: ENV_B.id })
    );

    expect(same.status).toBe(200);
    expect(other.status).toBe(403);
    expect(other.body).toMatchObject({ error: "This token isn't scoped to that environment." });
  });

  it("ignores the opt-in on an environment route", async () => {
    const result = await outcome(() =>
      assertUserActorScope(
        envToken,
        { ...projectScope, environmentId: ENV_B.id },
        { bindsTokenEnvironment: true }
      )
    );

    expect(result.status).toBe(403);
  });
});
