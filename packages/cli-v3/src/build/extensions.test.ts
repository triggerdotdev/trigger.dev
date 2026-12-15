import { describe, expect, test } from "vitest";
import type { BuildExtension, ResolvedConfig } from "@trigger.dev/core/v3/build";
import type { BuildManifest } from "@trigger.dev/core/v3/schemas";
import { syncEnvVars } from "../../../build/src/extensions/core/syncEnvVars.js";
import { createBuildEnvVarReport } from "./envVarReport.js";
import { createBuildContext, notifyExtensionOnBuildComplete } from "./extensions.js";

const buckets = ["env", "parentEnv", "secretEnv", "secretParentEnv"] as const;

describe("syncEnvVars through the deployment layer merger", () => {
  test.each(buckets)("preserves empty values in %s", async (bucket) => {
    const extension = syncEnvVars(() =>
      [
        { name: "CLEAR", value: "" },
        { name: "NEW_EMPTY", value: "" },
        { name: "UNCHANGED", value: "" },
        { name: "SPACE", value: "  " },
      ].map((item) => ({
        ...item,
        isSecret: bucket === "secretEnv" || bucket === "secretParentEnv",
        isParentEnv: bucket === "parentEnv" || bucket === "secretParentEnv",
      }))
    );
    const context = createBuildContext(
      "deploy",
      {
        project: "proj_test",
        workingDir: process.cwd(),
        build: { extensions: [extension] },
      } as ResolvedConfig,
      { allowEmptyEnvironmentVariableValues: true }
    );
    const manifest = await notifyExtensionOnBuildComplete(context, {
      environment: "prod",
      build: {},
      deploy: { env: { CLEAR: "old", UNCHANGED: "" } },
    } as BuildManifest);

    expect(manifest.deploy.sync?.[bucket]).toEqual({ CLEAR: "", NEW_EMPTY: "", SPACE: "  " });
  });

  test("override false protects existing values but allows a new empty variable", async () => {
    const context = createBuildContext(
      "deploy",
      {
        project: "proj_test",
        workingDir: process.cwd(),
        build: {
          extensions: [syncEnvVars(() => ({ EXISTING: "", NEW_EMPTY: "" }), { override: false })],
        },
      } as ResolvedConfig,
      { allowEmptyEnvironmentVariableValues: true }
    );
    const manifest = await notifyExtensionOnBuildComplete(context, {
      environment: "prod",
      build: {},
      deploy: { env: { EXISTING: "keep" } },
    } as BuildManifest);

    expect(manifest.deploy.sync?.env).toEqual({ NEW_EMPTY: "" });
  });
});

test.each([undefined, false])(
  "a missing or disabled server capability (%s) skips empty sync values",
  async (enabled) => {
    const context = createBuildContext(
      "deploy",
      {
        project: "proj_test",
        workingDir: process.cwd(),
        build: {
          extensions: [
            syncEnvVars(() => [
              { name: "EMPTY", value: "" },
              { name: "SECRET_EMPTY", value: "", isSecret: true },
              { name: "PARENT_EMPTY", value: "", isParentEnv: true },
              { name: "PARENT_SECRET_EMPTY", value: "", isParentEnv: true, isSecret: true },
              { name: "SET", value: "new" },
            ]),
          ],
        },
      } as ResolvedConfig,
      { allowEmptyEnvironmentVariableValues: enabled }
    );
    const manifest = await notifyExtensionOnBuildComplete(context, {
      environment: "prod",
      build: {},
      deploy: { env: { EMPTY: "old" } },
    } as BuildManifest);
    expect(manifest.deploy.sync?.env).toEqual({ SET: "new" });
    expect(manifest.deploy.sync?.parentEnv).toEqual({});
    expect(manifest.deploy.sync?.secretEnv).toEqual({});
    expect(manifest.deploy.sync?.secretParentEnv).toEqual({});
  }
);

describe("an extension whose onBuildComplete throws", () => {
  const brokenConfig = {
    project: "proj_test",
    workingDir: process.cwd(),
    build: {
      extensions: [
        {
          name: "BrokenExtension",
          onBuildComplete() {
            throw new Error("broke");
          },
        },
      ],
    },
  } as ResolvedConfig;
  const manifest = { environment: "prod", build: {}, deploy: {} } as BuildManifest;

  // characterization: deploy and dev log it and carry on
  test("is logged by default", async () => {
    const context = createBuildContext("deploy", brokenConfig);
    await expect(notifyExtensionOnBuildComplete(context, manifest)).resolves.toBeDefined();
  });

  // Catches: trigger build passing a check whose build extension failed
  test("fails the build, naming the extension, when asked to", async () => {
    const context = createBuildContext("deploy", brokenConfig);
    await expect(
      notifyExtensionOnBuildComplete(context, manifest, { failOnError: true })
    ).rejects.toThrow(/BrokenExtension.*broke/);
  });
});

describe("the build report from extensions", () => {
  const build = async (extensions: BuildExtension[], env: Record<string, string>) => {
    const envVarReport = createBuildEnvVarReport();
    const context = createBuildContext(
      "deploy",
      {
        project: "proj_test",
        workingDir: process.cwd(),
        build: { extensions },
      } as ResolvedConfig,
      { envVarReport }
    );
    const manifest = await notifyExtensionOnBuildComplete(context, {
      environment: "preview",
      branch: "feature-x",
      build: {},
      deploy: { env },
    } as BuildManifest);
    return { envVarReport, manifest };
  };

  test("records every name a sync returns, unchanged ones too, by environment", async () => {
    const { envVarReport, manifest } = await build(
      [
        syncEnvVars(() => [
          { name: "CHANGED", value: "new" },
          { name: "UNCHANGED", value: "same" },
          { name: "EMPTY", value: "" },
          { name: "SECRET", value: "s", isSecret: true },
          { name: "PARENT", value: "p", isParentEnv: true },
          { name: "SECRET_PARENT", value: "sp", isParentEnv: true, isSecret: true },
        ]),
      ],
      { CHANGED: "old", UNCHANGED: "same" }
    );

    expect(manifest.deploy.sync?.env).toEqual({ CHANGED: "new" });
    expect([...envVarReport.synced].sort()).toEqual(["CHANGED", "SECRET", "UNCHANGED"]);
    expect([...envVarReport.syncedParent].sort()).toEqual(["PARENT", "SECRET_PARENT"]);
  });

  test("leaves out a name a sync without override does not write", async () => {
    const { envVarReport, manifest } = await build(
      [syncEnvVars(() => ({ EXISTING: "from-sync", NEW: "new" }), { override: false })],
      { EXISTING: "from-dashboard" }
    );

    expect(manifest.deploy.sync?.env).toEqual({ NEW: "new" });
    expect([...envVarReport.synced]).toEqual(["NEW"]);
  });
});
