import { once } from "node:events";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CliApiClient } from "../apiClient.js";
import { readBuildEnvVars, skippedSyncWarning, syncEnvVarsWithServer } from "./buildEnvVars.js";

type Reply = { status: number; body: unknown };

const buildVariables = {
  allowEmptyEnvironmentVariableValues: true,
  variables: { FROM: "build-envvars" },
};
const allVariables = { variables: { FROM: "envvars" } };

describe("build environment variables", () => {
  const requests: { method: string; path: string; headers: IncomingHttpHeaders; body: any }[] = [];
  let buildReply: Reply;
  let importReplies: Reply[];
  let apiUrl: string;

  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
    requests.push({ method: request.method!, path: request.url!, headers: request.headers, body });

    let reply: Reply = { status: 500, body: { error: "unexpected request" } };
    if (request.url!.endsWith("/build-envvars")) reply = buildReply;
    if (request.url!.endsWith("/envvars")) reply = { status: 200, body: allVariables };
    if (request.url!.endsWith("/import")) {
      reply = importReplies.shift() ?? { status: 200, body: { success: true } };
    }

    response.writeHead(reply.status, { "Content-Type": "application/json" });
    response.end(JSON.stringify(reply.body));
  });

  beforeAll(async () => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.close();
    await once(server, "close");
  });

  beforeEach(() => {
    requests.length = 0;
    buildReply = { status: 200, body: buildVariables };
    importReplies = [];
  });

  const client = (branch?: string) => new CliApiClient(apiUrl, "tr_prod_key", branch);
  const paths = () => requests.map((request) => request.path);

  describe("readBuildEnvVars", () => {
    it("reads the build endpoint with the key and the preview branch", async () => {
      await expect(readBuildEnvVars(client("feature-x"), "proj_ref")).resolves.toEqual(
        buildVariables
      );

      expect(paths()).toEqual(["/api/v1/projects/proj_ref/build-envvars"]);
      expect(requests[0]!.headers).toMatchObject({
        authorization: "Bearer tr_prod_key",
        "x-trigger-branch": "feature-x",
      });
    });

    it.each([
      ["404", { status: 404, body: { error: "Not found" } }],
      ["400 Invalid Params", { status: 400, body: { error: "Invalid Params" } }],
      [
        "401 Invalid or Missing Access Token",
        { status: 401, body: { error: "Invalid or Missing Access Token" } },
      ],
    ])("falls back to /envvars on %s", async (_, reply) => {
      buildReply = reply;

      await expect(readBuildEnvVars(client(), "proj_ref")).resolves.toEqual(allVariables);

      expect(paths()).toEqual([
        "/api/v1/projects/proj_ref/build-envvars",
        "/api/v1/projects/proj_ref/envvars",
      ]);
    });

    it.each([
      [400, "Invalid params"],
      [
        400,
        "Development environments have no builds. Read Development variables from /api/v1/projects/proj_ref/envvars.",
      ],
      [401, "Invalid or Missing API key"],
      [404, "Project not found"],
      [404, "Environment not found"],
      [403, "Unauthorized"],
    ])("stops with the server's message on %i %s", async (status, error) => {
      buildReply = { status, body: { error } };

      await expect(readBuildEnvVars(client(), "proj_ref")).rejects.toThrow(
        `Failed to read the environment variables for this build: ${error}`
      );

      expect(paths()).toEqual(["/api/v1/projects/proj_ref/build-envvars"]);
    });
  });

  describe("syncEnvVarsWithServer", () => {
    it("marks both imports as from a build and adds up the skipped counts", async () => {
      importReplies = [
        { status: 200, body: { success: true, skippedCount: 2 } },
        { status: 200, body: { success: true, skippedCount: 1 } },
      ];

      const result = await syncEnvVarsWithServer(
        client(),
        "proj_ref",
        "prod",
        { PLAIN: "1" },
        {},
        { SECRET: "2" },
        {},
        "deployment_abc"
      );

      expect(result).toEqual({
        success: true,
        data: { success: true, skippedCount: 3, parentSynced: false },
      });
      expect(requests.map(({ path, body }) => ({ path, body }))).toEqual([
        {
          path: "/api/v1/projects/proj_ref/envvars/prod/import",
          body: {
            variables: { PLAIN: "1" },
            override: true,
            fromBuild: { deploymentId: "deployment_abc" },
          },
        },
        {
          path: "/api/v1/projects/proj_ref/envvars/prod/import",
          body: {
            variables: { SECRET: "2" },
            override: true,
            isSecret: true,
            fromBuild: { deploymentId: "deployment_abc" },
          },
        },
      ]);
    });

    it("sends fromBuild without a deployment id and counts 0 from a server without skippedCount", async () => {
      const result = await syncEnvVarsWithServer(client(), "proj_ref", "prod", { PLAIN: "1" });

      expect(result).toEqual({
        success: true,
        data: { success: true, skippedCount: 0, parentSynced: false },
      });
      expect(requests[0]!.body.fromBuild).toEqual({});
    });

    it.each([
      [[true, true], true],
      [[true, undefined], true],
      [[true, false], false],
      [[false, true], false],
      [[undefined, undefined], false],
    ])("reports parentSucceeded %j as parentSynced %s", async (parentSucceeded, parentSynced) => {
      importReplies = parentSucceeded.map((value) => ({
        status: 200,
        body: { success: true, parentSucceeded: value },
      }));

      const result = await syncEnvVarsWithServer(
        client("feature-x"),
        "proj_ref",
        "preview",
        { PLAIN: "1" },
        { PARENT: "1" },
        { SECRET: "2" },
        { SECRET_PARENT: "2" }
      );

      expect(result).toMatchObject({ success: true, data: { parentSynced } });
    });

    it("sends parent variables only on the call that has them", async () => {
      importReplies = [
        { status: 200, body: { success: true, parentSucceeded: true } },
        { status: 200, body: { success: true } },
      ];

      const result = await syncEnvVarsWithServer(
        client("feature-x"),
        "proj_ref",
        "preview",
        { PLAIN: "1" },
        { PARENT: "1" },
        { SECRET: "2" },
        {}
      );

      expect(requests.map(({ body }) => body.parentVariables)).toEqual([
        { PARENT: "1" },
        undefined,
      ]);
      expect(result).toMatchObject({ success: true, data: { parentSynced: true } });
    });

    it("returns the server's error when an import fails", async () => {
      importReplies = [{ status: 403, body: { error: "Unauthorized" } }];

      const result = await syncEnvVarsWithServer(client(), "proj_ref", "prod", { PLAIN: "1" });

      expect(result).toMatchObject({ success: false, error: "Unauthorized", statusCode: 403 });
    });
  });
});

describe("skippedSyncWarning", () => {
  const link = "https://cloud.trigger.dev/projects/v3/proj_test/deployments/abc123";

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("says nothing when no names were skipped", () => {
    expect(skippedSyncWarning(0, link)).toBeUndefined();
  });

  it("counts the skipped names and links the deployment", () => {
    expect(skippedSyncWarning(1, link)).toEqual({
      header: "1 variable was not synced because it is not available in builds",
      body: `See the deployment: ${link}`,
    });
    expect(skippedSyncWarning(3, link)?.header).toBe(
      "3 variables were not synced because they are not available in builds"
    );
  });

  it("leaves the link out when there is none or link output is disabled", () => {
    expect(skippedSyncWarning(2)?.body).toBeUndefined();

    vi.stubEnv("TRIGGER_DEPLOYMENT_LINK_OUTPUT_DISABLED", "1");
    expect(skippedSyncWarning(2, link)).toEqual({
      header: "2 variables were not synced because they are not available in builds",
      body: undefined,
    });
  });
});
