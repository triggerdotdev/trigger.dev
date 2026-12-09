import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { CliApiClient } from "../apiClient.js";
import type { DevCommandOptions } from "../commands/dev.js";
import type { ResolvedConfig } from "@trigger.dev/core/v3/build";
import { startWorkerRuntime } from "./devSupervisor.js";

async function serveConfig({
  projectRef,
  unauthorized = 0,
}: {
  projectRef?: string;
  unauthorized?: number;
}) {
  const requests: { path?: string; authorization?: string }[] = [];
  const server = createServer((req, res) => {
    requests.push({ path: req.url, authorization: req.headers.authorization });
    const reject = requests.length <= unauthorized;
    res.writeHead(reject ? 401 : 200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify(
        reject
          ? { error: "Invalid API key" }
          : {
              projectRef,
              environmentId: "env_test",
              dequeueIntervalWithRun: 10,
              dequeueIntervalWithoutRun: 10,
              maxConcurrentRuns: 1,
              engineUrl: apiUrl,
            }
      )
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { apiUrl, requests };
}

const project = "proj_target";
const configPath = "/engine/v1/dev/config";

describe("dev config", () => {
  it.each([
    [undefined, /upgrade the server or use the previous CLI/i],
    ["proj_other", /does not belong to the target project/],
  ])(
    "rejects an unverified project ref (%s) before any other request",
    async (projectRef, error) => {
      const { apiUrl, requests } = await serveConfig({ projectRef });
      const workingDir = await mkdtemp(join(tmpdir(), "dev-config-"));
      onTestFinished(() => rm(workingDir, { recursive: true, force: true }));
      const startup = startWorkerRuntime({
        client: new CliApiClient(apiUrl, "explicit-key"),
        config: { project, workingDir } as ResolvedConfig,
        args: {} as DevCommandOptions,
        name: undefined,
        dashboardUrl: apiUrl,
      }).then((runtime) => runtime.shutdown());

      await expect(startup).rejects.toThrow(error);
      expect(requests.map(({ path }) => path)).toEqual([configPath]);
    }
  );

  it("only retries a new key and does not activate a replacement during the probe", async () => {
    const { apiUrl, requests } = await serveConfig({ projectRef: project, unauthorized: 2 });
    const client = new CliApiClient(apiUrl, "current-key");

    expect(await client.dev.config()).toMatchObject({ success: false, statusCode: 401 });
    expect(requests).toHaveLength(1);

    expect(await client.dev.config("fresh-key")).toMatchObject({
      success: true,
      data: { projectRef: project },
    });
    expect(requests.map(({ authorization }) => authorization)).toEqual([
      "Bearer current-key",
      "Bearer fresh-key",
      "Bearer fresh-key",
    ]);
    expect(client.accessToken).toBe("current-key");
  });

  it("stops retrying a fresh key that is still rejected", async () => {
    const { apiUrl, requests } = await serveConfig({ unauthorized: Infinity });
    const client = new CliApiClient(apiUrl, "current-key");

    expect(await client.dev.config("fresh-key")).toMatchObject({ success: false, statusCode: 401 });
    expect(requests).toHaveLength(5);
  });
});
