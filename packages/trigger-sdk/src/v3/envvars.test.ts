import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { apiClientManager, taskContext } from "@trigger.dev/core/v3";
import { unregisterGlobal } from "../../../core/dist/esm/v3/utils/globals.js";
import * as envvars from "./envvars.js";

const base = "/api/v1/projects";
const options = { retry: { maxAttempts: 1 } };

type Call = {
  name: string;
  run: () => Promise<unknown>;
  request: string;
  body?: unknown;
  withOptions?: boolean;
};

const explicitCalls: Call[] = [
  {
    name: "list",
    run: () => envvars.list("proj_explicit", "staging"),
    request: `GET ${base}/proj_explicit/envvars/staging`,
  },
  {
    name: "list with request options",
    run: () => envvars.list("proj_explicit", "staging", options),
    request: `GET ${base}/proj_explicit/envvars/staging`,
    withOptions: true,
  },
  {
    name: "create",
    run: () => envvars.create("proj_explicit", "staging", { name: "NAME", value: "x" }),
    request: `POST ${base}/proj_explicit/envvars/staging`,
    body: { name: "NAME", value: "x" },
  },
  {
    name: "upload",
    run: () => envvars.upload("proj_explicit", "staging", { variables: { NAME: "x" } }),
    request: `POST ${base}/proj_explicit/envvars/staging/import`,
    body: { variables: { NAME: "x" } },
  },
  {
    name: "retrieve",
    run: () => envvars.retrieve("proj_explicit", "staging", "NAME"),
    request: `GET ${base}/proj_explicit/envvars/staging/NAME`,
  },
  {
    name: "update",
    run: () => envvars.update("proj_explicit", "staging", "NAME", { value: "x" }),
    request: `PUT ${base}/proj_explicit/envvars/staging/NAME`,
    body: { value: "x" },
  },
  {
    name: "update with request options",
    run: () => envvars.update("proj_explicit", "staging", "NAME", { value: "x" }, options),
    request: `PUT ${base}/proj_explicit/envvars/staging/NAME`,
    body: { value: "x" },
    withOptions: true,
  },
  {
    name: "del",
    run: () => envvars.del("proj_explicit", "staging", "NAME"),
    request: `DELETE ${base}/proj_explicit/envvars/staging/NAME`,
  },
];

const inTaskCalls: Call[] = [
  {
    name: "list",
    run: () => envvars.list(),
    request: `GET ${base}/proj_ctx/envvars/prod`,
  },
  {
    name: "list with request options",
    run: () => envvars.list(options),
    request: `GET ${base}/proj_ctx/envvars/prod`,
    withOptions: true,
  },
  {
    name: "create",
    run: () => envvars.create({ name: "NAME", value: "x" }),
    request: `POST ${base}/proj_ctx/envvars/prod`,
    body: { name: "NAME", value: "x" },
  },
  {
    name: "upload",
    run: () => envvars.upload({ variables: { NAME: "x" } }),
    request: `POST ${base}/proj_ctx/envvars/prod/import`,
    body: { variables: { NAME: "x" } },
  },
  {
    name: "retrieve",
    run: () => envvars.retrieve("NAME"),
    request: `GET ${base}/proj_ctx/envvars/prod/NAME`,
  },
  {
    name: "update",
    run: () => envvars.update("NAME", { value: "x" }),
    request: `PUT ${base}/proj_ctx/envvars/prod/NAME`,
    body: { value: "x" },
  },
  {
    name: "update with request options",
    run: () => envvars.update("NAME", { value: "x" }, options),
    request: `PUT ${base}/proj_ctx/envvars/prod/NAME`,
    body: { value: "x" },
    withOptions: true,
  },
  {
    name: "del",
    run: () => envvars.del("NAME"),
    request: `DELETE ${base}/proj_ctx/envvars/prod/NAME`,
  },
];

const noSlug = undefined as unknown as string;

const missingArgumentCalls = [
  {
    name: "list with an undefined project ref",
    run: () => envvars.list(undefined as unknown as string, "staging"),
    error: "projectRef is required",
  },
  {
    name: "list with an undefined slug",
    run: () => envvars.list("proj_explicit", noSlug),
    error: "slug is required",
  },
  {
    name: "create with an undefined slug",
    run: () => envvars.create("proj_explicit", noSlug, { name: "NAME", value: "x" }),
    error: "slug is required",
  },
  {
    name: "upload with an undefined slug",
    run: () => envvars.upload("proj_explicit", noSlug, { variables: { NAME: "x" } }),
    error: "slug is required",
  },
  {
    name: "retrieve with an undefined slug",
    run: () => envvars.retrieve("proj_explicit", noSlug, "NAME"),
    error: "slug is required",
  },
  {
    name: "update with an undefined slug",
    run: () => envvars.update("proj_explicit", noSlug, "NAME", { value: "x" }),
    error: "slug is required",
  },
  {
    name: "del with an undefined slug",
    run: () => envvars.del("proj_explicit", noSlug, "NAME"),
    error: "slug is required",
  },
];

describe("envvars", () => {
  let server: Server;
  let baseUrl: string;
  let received: { request: string; body: unknown }[] = [];
  let status = 200;

  beforeEach(async () => {
    received = [];
    status = 200;
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const url = req.url ?? "";
        const raw = Buffer.concat(chunks).toString();
        received.push({
          request: `${req.method} ${url}`,
          body: raw ? JSON.parse(raw) : undefined,
        });
        if (status !== 200) {
          return json(res, { error: "failed" }, status);
        }
        if (req.method === "GET" && url.endsWith("/NAME")) {
          return json(res, { name: "NAME", value: "x", isSecret: false });
        }
        return json(res, req.method === "GET" ? [] : { success: true });
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        resolve();
      });
    });
  });

  afterEach(async () => {
    unregisterGlobal("task-context");
    apiClientManager.disable();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function withApiClient(run: () => Promise<unknown>) {
    return apiClientManager.runWithConfig(
      { baseURL: baseUrl, accessToken: "tr_test_key" },
      async () => run()
    );
  }

  async function expectRequest({ run, request, body, withOptions }: Call) {
    if (withOptions) {
      status = 500;
      await expect(withApiClient(run)).rejects.toThrow();
    } else {
      await withApiClient(run);
    }

    expect(received).toEqual([{ request, body }]);
  }

  describe("outside a task", () => {
    it.each(explicitCalls)("$name sends the given project and environment", expectRequest);

    it.each(inTaskCalls)("$name without a project ref throws", async ({ run }) => {
      await expect(withApiClient(run)).rejects.toThrow("projectRef is required");
      expect(received).toEqual([]);
    });

    it.each(missingArgumentCalls)("$name throws", async ({ run, error }) => {
      await expect(withApiClient(run)).rejects.toThrow(error);
      expect(received).toEqual([]);
    });
  });

  describe("inside a task", () => {
    beforeEach(() => {
      taskContext.setGlobalTaskContext({
        ctx: { project: { ref: "proj_ctx" }, environment: { slug: "prod" } },
      } as unknown as Parameters<typeof taskContext.setGlobalTaskContext>[0]);
    });

    it.each(explicitCalls)(
      "$name sends the given project and environment, not the run's",
      expectRequest
    );

    it.each(inTaskCalls)("$name defaults to the run's project and environment", expectRequest);

    it.each(missingArgumentCalls)(
      "$name throws instead of using the run's",
      async ({ run, error }) => {
        await expect(withApiClient(run)).rejects.toThrow(error);
        expect(received).toEqual([]);
      }
    );
  });
});

function json(response: ServerResponse, body: unknown, status = 200) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}
