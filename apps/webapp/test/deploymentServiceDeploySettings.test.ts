import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  isBillingConfigured: vi.fn<() => boolean>(),
  env: { DEPLOY_BUILD_PATH: "native_local_bundle" as string },
}));

vi.mock("~/services/platform.v3.server", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isBillingConfigured: mocks.isBillingConfigured,
}));
vi.mock("~/env.server", async (importOriginal) => {
  const original = (await importOriginal()) as { env: Record<string, unknown> };
  return {
    ...original,
    env: new Proxy(original.env, {
      get: (target, key) =>
        key === "DEPLOY_BUILD_PATH" ? mocks.env.DEPLOY_BUILD_PATH : target[key as string],
    }),
  };
});

import { DeploymentService } from "~/v3/services/deployment.server";

type EnvType = "DEVELOPMENT" | "PREVIEW" | "STAGING" | "PRODUCTION";
type EnvSlug = "dev" | "staging" | "prod" | "preview";

const SLUG: Record<EnvType, EnvSlug> = {
  DEVELOPMENT: "dev",
  STAGING: "staging",
  PRODUCTION: "prod",
  PREVIEW: "preview",
};

function resolve(type: EnvType, target = { projectRef: "proj_ref", envSlug: SLUG[type] }) {
  return new DeploymentService().getDeploySettings(
    {
      type,
      project: { externalRef: "proj_ref" },
      organization: { featureFlags: {} },
    } as any,
    target
  );
}

async function path(type: EnvType) {
  const result = await resolve(type);
  if (result.isErr()) throw new Error(result.error.type);
  return [result.value.buildPath, result.value.buildPathSource];
}

describe("DeploymentService.getDeploySettings", () => {
  beforeEach(() => {
    mocks.isBillingConfigured.mockReset().mockReturnValue(true);
    mocks.env.DEPLOY_BUILD_PATH = "native_local_bundle";
  });

  it("rejects a target that is not the key's project or environment type", async () => {
    for (const target of [
      { projectRef: "proj_other", envSlug: "prod" as const },
      { projectRef: "proj_ref", envSlug: "staging" as const },
      { projectRef: "proj_ref", envSlug: "preview" as const },
    ]) {
      const result = await resolve("PRODUCTION", target);
      expect(result.isErr() && result.error).toEqual({ type: "environment_mismatch" });
    }
  });

  it("uses DEPLOY_BUILD_PATH for every environment type", async () => {
    for (const type of ["DEVELOPMENT", "PREVIEW", "STAGING", "PRODUCTION"] as const) {
      expect(await path(type)).toEqual(["native_local_bundle", "env"]);
    }
  });

  it("is depot when the native build server is unavailable, whatever DEPLOY_BUILD_PATH says", async () => {
    mocks.isBillingConfigured.mockReturnValue(false);
    expect(await path("PRODUCTION")).toEqual(["depot", "unavailable"]);
  });
});
