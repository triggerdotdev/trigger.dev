import { ReportBuildEnvironmentVariablesRequestBody } from "@trigger.dev/core/v3";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CliApiClient } from "../apiClient.js";
import { createBuildEnvVarReport } from "../build/envVarReport.js";
import {
  countBuildVariables,
  postBuildEnvVarReport,
  reportBuildEnvVars,
  toReportRequestBody,
} from "./buildEnvVarReport.js";

type Reply = { status: number; body: unknown };

describe("build variable report", () => {
  const requests: { method: string; path: string; rawBody: string }[] = [];
  let replies: Reply[];
  let apiUrl: string;

  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    requests.push({
      method: request.method!,
      path: request.url!,
      rawBody: Buffer.concat(chunks).toString(),
    });

    const reply = replies.shift() ?? { status: 200, body: { success: true } };
    if (reply.status === 0) return;
    response.writeHead(reply.status, { "Content-Type": "application/json" });
    response.end(JSON.stringify(reply.body));
  });

  beforeAll(async () => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    server.close();
    await once(server, "close");
  });

  beforeEach(() => {
    requests.length = 0;
    replies = [];
  });

  const client = () => new CliApiClient(apiUrl, "tr_prod_key");

  const buildReport = () => {
    const report = createBuildEnvVarReport();
    report.synced.add("PUBLIC_URL");
    report.syncedParent.add("SHARED_URL");
    return report;
  };

  describe("reportBuildEnvVars", () => {
    it("posts the names the sync returned", async () => {
      await reportBuildEnvVars(client(), "deployment_abc", buildReport(), { parentSynced: true });

      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        method: "POST",
        path: "/api/v1/deployments/deployment_abc/build-env-var-report",
      });
      expect(JSON.parse(requests[0]!.rawBody)).toEqual({
        synced: ["PUBLIC_URL"],
        syncedParent: ["SHARED_URL"],
      });
    });

    it("leaves out the parent's names when the parent import did not succeed", async () => {
      await reportBuildEnvVars(client(), "deployment_abc", buildReport(), { parentSynced: false });

      expect(JSON.parse(requests[0]!.rawBody)).toEqual({ synced: ["PUBLIC_URL"] });
    });

    it("posts nothing when the sync returned no names", async () => {
      await expect(
        reportBuildEnvVars(client(), "deployment_abc", createBuildEnvVarReport(), {
          parentSynced: true,
        })
      ).resolves.toBe(false);

      expect(requests).toHaveLength(0);
    });

    it("treats a 404 from an older server as no report support", async () => {
      replies = [{ status: 404, body: { error: "Not found" } }];

      await expect(
        reportBuildEnvVars(client(), "deployment_abc", buildReport(), { parentSynced: true })
      ).resolves.toBe(false);

      expect(requests).toHaveLength(1);
    });

    it("does not fail the deploy when the server errors or cannot be reached", async () => {
      replies = [
        { status: 500, body: { error: "boom" } },
        { status: 500, body: { error: "boom" } },
        { status: 500, body: { error: "boom" } },
      ];

      await expect(
        reportBuildEnvVars(client(), "deployment_abc", buildReport(), { parentSynced: true })
      ).resolves.toBe(false);
      expect(requests).toHaveLength(2);

      await expect(
        reportBuildEnvVars(
          new CliApiClient("http://127.0.0.1:1", "tr_prod_key"),
          "deployment_abc",
          buildReport(),
          { parentSynced: true }
        )
      ).resolves.toBe(false);
    }, 30_000);

    it("retries once when the server answers 5xx, as on a lock wait", async () => {
      replies = [{ status: 500, body: { error: "lock timeout" } }];

      await expect(
        reportBuildEnvVars(client(), "deployment_abc", buildReport(), { parentSynced: true })
      ).resolves.toBe(true);
      expect(requests).toHaveLength(2);
      expect(requests[1]!.rawBody).toBe(requests[0]!.rawBody);
    });

    it("gives up on a server that accepts the report and never answers", async () => {
      replies = [
        { status: 0, body: null },
        { status: 0, body: null },
        { status: 0, body: null },
      ];
      const started = Date.now();

      await expect(
        postBuildEnvVarReport(
          client(),
          "deployment_abc",
          toReportRequestBody({ env: buildReport().synced }),
          300
        )
      ).resolves.toBe(false);

      expect(Date.now() - started).toBeLessThan(5_000);
    });
  });

  describe("countBuildVariables", () => {
    it("counts the project's variables, not the platform's TRIGGER_ ones", () => {
      expect(countBuildVariables({ DATABASE_URL: "x", REGION: "y", TRIGGER_API_URL: "z" })).toBe(2);
    });
  });

  describe("toReportRequestBody", () => {
    it("drops what the server would refuse, so the rest of the report still lands", () => {
      const synced = new Set(["GOOD", "HAS=EQUALS", "HAS SPACE", "x".repeat(1_025), "\u0000"]);
      const parent = new Set<string>();
      for (let i = 0; i < 1_200; i++) parent.add(`PARENT_${String(i).padStart(4, "0")}`);

      const body = toReportRequestBody({ env: synced, parent });

      expect(body.synced).toEqual(["GOOD"]);
      expect(body.syncedParent).toHaveLength(1_000);
      expect(ReportBuildEnvironmentVariablesRequestBody.safeParse(body).success).toBe(true);
    });

    it("stays under the server's body limit when every name is long", () => {
      const synced = new Set<string>();
      const parent = new Set<string>();
      for (let i = 0; i < 1_000; i++) {
        synced.add(`SYNCED_${i}_${"S".repeat(1_000)}`);
        parent.add(`PARENT_${i}_${"P".repeat(1_000)}`);
      }

      const body = toReportRequestBody({ env: synced, parent });

      expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThan(256 * 1024);
      expect(body.synced!.length).toBeGreaterThan(0);
      expect(ReportBuildEnvironmentVariablesRequestBody.safeParse(body).success).toBe(true);
    });
  });
});
