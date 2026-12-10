import { describe, expect, it, vi } from "vitest";

// Drives real API routes that read the body with request.json() themselves, past their auth, with
// a body that isn't JSON. Auth is stubbed to succeed so the request reaches the body parse.
const ENV = {
  id: "env_1",
  type: "PRODUCTION",
  slug: "prod",
  apiKey: "tr_prod_1",
  organizationId: "org_1",
  projectId: "proj_1",
  organization: { id: "org_1", slug: "org-1", title: "Org", featureFlags: {} },
  project: { id: "proj_1", name: "Project", externalRef: "proj_1" },
};
const ability = { can: () => true, canSuper: () => true };

vi.mock("~/db.server", () => ({
  prisma: { environmentVariable: { findFirst: async () => ({ id: "ev_1", key: "FOO" }) } },
  $replica: {},
}));
vi.mock("~/services/apiAuth.server", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  authenticateApiKeyWithScope: async () => ({
    ok: true,
    authentication: { ok: true, environment: ENV, ability, type: "PRIVATE" },
  }),
  authenticateRequest: async () => ({ type: "personalAccessToken", result: { userId: "user_1" } }),
  authenticatedEnvironmentForAuthentication: async () => ENV,
}));
vi.mock("~/services/authTelemetry.server", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  authenticateBearerWithTelemetry: async () => ({
    ok: true,
    environment: ENV,
    subject: { type: "private" },
    ability,
  }),
}));
vi.mock("~/services/apiKeyGraceWindow.server", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isApiKeyInGraceWindow: async () => false,
}));
vi.mock("~/services/environmentVariableApiAccess.server", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  authenticateEnvVarApiRequest: async () => ({
    ok: true,
    authentication: { type: "personalAccessToken", result: { userId: "user_1" } },
  }),
  authenticateEnvVarWriteRequest: async () => ({
    ok: true,
    authentication: { type: "personalAccessToken", result: { userId: "user_1" } },
  }),
  authorizeEnvVarApiRequest: async () => undefined,
  authorizeEnvVarWriteRequest: async () => undefined,
  authorizePatEnvironmentAccess: async () => undefined,
}));
vi.mock("~/models/schedules.server", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getScheduleEnvVisibility: async () => ({ status: "visible" }),
}));
vi.mock("~/services/monitoringAlertsApi.server", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  monitoringAlertsRouteContext: async () => ({}),
}));
vi.mock("~/services/personalAccessToken.server", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  updateLastAccessedAtIfStale: async () => undefined,
}));
vi.mock("~/services/rbac.server", async (importOriginal) => {
  const actual = await importOriginal<{ rbac: object }>();
  return {
    ...actual,
    rbac: new Proxy(actual.rbac, {
      get: (target, key) =>
        key === "authenticatePat"
          ? async () => ({
              ok: true,
              userId: "user_1",
              tokenId: "pat_1",
              lastAccessedAt: new Date(),
              ability,
            })
          : Reflect.get(target, key),
    }),
  };
});

import { action as token } from "~/routes/api.v1.token";
import { action as authJwt } from "~/routes/api.v1.auth.jwt";
import { action as envJwt } from "~/routes/api.v1.projects.$projectRef.$env.jwt";
import { action as deployments } from "~/routes/api.v1.deployments";
import { action as deploymentWorkers } from "~/routes/api.v1.deployments.$deploymentId.background-workers";
import { action as finalizeV1 } from "~/routes/api.v1.deployments.$deploymentId.finalize";
import { action as finalizeV2 } from "~/routes/api.v2.deployments.$deploymentId.finalize";
import { action as finalizeV3 } from "~/routes/api.v3.deployments.$deploymentId.finalize";
import { action as projectWorkers } from "~/routes/api.v1.projects.$projectRef.background-workers";
import { action as schedules } from "~/routes/api.v1.schedules";
import { action as schedule } from "~/routes/api.v1.schedules.$scheduleId";
import { action as alertChannels } from "~/routes/api.v1.projects.$projectRef.alertChannels";
import { action as envvar } from "~/routes/api.v1.projects.$projectRef.envvars.$slug.$name";
import { action as envvarImport } from "~/routes/api.v1.projects.$projectRef.envvars.$slug.import";
import { action as envvars } from "~/routes/api.v1.projects.$projectRef.envvars.$slug";

type Action = (args: any) => Promise<unknown>;

const routes: Array<[string, Action, Record<string, string>, string?, number?]> = [
  // The one unauthenticated route; it answers every invalid body with a 422.
  ["/api/v1/token", token, {}, "POST", 422],
  ["/api/v1/auth/jwt", authJwt, {}],
  ["/api/v1/projects/proj_1/prod/jwt", envJwt, { projectRef: "proj_1", env: "prod" }],
  ["/api/v1/deployments", deployments, {}],
  ["/api/v1/deployments/dep_1/background-workers", deploymentWorkers, { deploymentId: "dep_1" }],
  ["/api/v1/deployments/dep_1/finalize", finalizeV1, { deploymentId: "dep_1" }],
  ["/api/v2/deployments/dep_1/finalize", finalizeV2, { deploymentId: "dep_1" }],
  ["/api/v3/deployments/dep_1/finalize", finalizeV3, { deploymentId: "dep_1" }],
  ["/api/v1/projects/proj_1/background-workers", projectWorkers, { projectRef: "proj_1" }],
  ["/api/v1/schedules", schedules, {}],
  ["/api/v1/schedules/sched_1", schedule, { scheduleId: "sched_1" }, "PUT"],
  ["/api/v1/projects/proj_1/alertChannels", alertChannels, { projectRef: "proj_1" }],
  [
    "/api/v1/projects/proj_1/envvars/prod/FOO",
    envvar,
    { projectRef: "proj_1", slug: "prod", name: "FOO" },
    "PUT",
  ],
  [
    "/api/v1/projects/proj_1/envvars/prod/import",
    envvarImport,
    { projectRef: "proj_1", slug: "prod" },
  ],
  ["/api/v1/projects/proj_1/envvars/prod", envvars, { projectRef: "proj_1", slug: "prod" }],
];

describe("routes that parse the JSON body themselves", () => {
  // Catches: request.json() threw a SyntaxError on a body that isn't JSON, which the route
  // answered as a 500 (or Remix did, outside any try).
  it.each(routes)(
    "%s answers a malformed JSON body with a 4xx",
    async (path, action, params, method = "POST", expected = 400) => {
      const request = new Request(`http://localhost${path}`, {
        method,
        headers: { Authorization: "Bearer tr_pat_1", "content-type": "application/json" },
        body: "{",
      });
      let result: unknown;
      try {
        result = await action({ request, params, context: {} });
      } catch (error) {
        result = error;
      }
      expect(result).toBeInstanceOf(Response);
      expect((result as Response).status).toBe(expected);
    }
  );
});

describe("envvar import", () => {
  // Catches: request.formData() threw on a multipart body that doesn't parse, which answered 500.
  it("answers a malformed multipart body with a 400", async () => {
    const request = new Request("http://localhost/api/v1/projects/proj_1/envvars/prod/import", {
      method: "POST",
      headers: {
        Authorization: "Bearer tr_pat_1",
        "content-type": "multipart/form-data; boundary=x",
      },
      body: "not multipart",
    });
    let result: unknown;
    try {
      result = await envvarImport({ request, params: { projectRef: "proj_1", slug: "prod" } });
    } catch (error) {
      result = error;
    }
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(400);
    expect(await (result as Response).json()).toEqual({ error: "Invalid file" });
  });
});
