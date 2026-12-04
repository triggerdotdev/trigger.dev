import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { apiClientManager } from "@trigger.dev/core/v3";
import { runInMockTaskContext } from "@trigger.dev/core/v3/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chat } from "./ai.js";
import { auth } from "./auth.js";
import { AgentChat } from "./chat-client.js";

const ROOT_KEY = "tr_prod_0123456789abcdefghijklmn";
const ADDITIONAL_KEY = "tr_prod_sk_0123456789abcdefghijklmn";
const RUN_TOKEN = [
  { alg: "RS256", typ: "run+jwt" },
  {
    sub: "run_parent",
    token_use: "run",
    aud: "trigger:api",
    scopes: ["admin"],
    exp: Math.floor(Date.now() / 1000) + 3600,
  },
]
  .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
  .concat("signature")
  .join(".");
const ENV_KEYS = [
  "TRIGGER_API_URL",
  "TRIGGER_SECRET_KEY",
  "TRIGGER_ACCESS_TOKEN",
  "TRIGGER_RUN_TOKEN",
] as const;

type ReceivedRequest = {
  url: string;
  authorization?: string;
  body: unknown;
};

describe("public token minting with run credentials", () => {
  let server: Server;
  let baseURL: string;
  let requests: ReceivedRequest[];
  let publicTokenStatus: number;
  let reconnectToken: string | undefined;
  let disconnectStream: boolean;
  let holdFirstStream: Promise<void> | undefined;
  let releaseHold: (() => void) | undefined;
  let streamStatus: number;
  let streamRequests: { authorization?: string; operation?: string; reason?: string }[];
  let previousEnv: Record<string, string | undefined>;

  beforeEach(async () => {
    previousEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
    apiClientManager.disable();
    requests = [];
    publicTokenStatus = 200;
    reconnectToken = undefined;
    disconnectStream = false;
    holdFirstStream = undefined;
    releaseHold = undefined;
    streamStatus = 200;
    streamRequests = [];
    server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const rawBody = Buffer.concat(chunks).toString();
      requests.push({
        url: request.url ?? "",
        authorization: request.headers.authorization,
        body: rawBody ? JSON.parse(rawBody) : undefined,
      });

      let status = 200;
      let body: unknown;
      switch (request.url) {
        case "/api/v1/auth/public-tokens":
          status = publicTokenStatus;
          body = status === 200 ? { token: "server-minted-token" } : { error: "Not found" };
          break;
        case "/api/v1/sessions":
          body = {
            id: "session_test",
            externalId: "chat-test",
            type: "chat.agent",
            taskIdentifier: "chat-task",
            runId: "run_chat",
            publicAccessToken: "session-token",
            tags: [],
            metadata: null,
            closedAt: null,
            closedReason: null,
            expiresAt: null,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            isCached: false,
          };
          break;
        case "/realtime/v1/sessions/chat-test/in/append":
          body = { ok: true };
          break;
        case "/realtime/v1/sessions/chat-test/out":
          streamRequests.push({
            authorization: request.headers.authorization,
            operation: request.headers["x-trigger-sdk-operation"] as string | undefined,
            reason: request.headers["x-trigger-sdk-credential-reason"] as string | undefined,
          });
          if (streamStatus !== 200) {
            response.writeHead(streamStatus).end();
            return;
          }
          if (reconnectToken && streamRequests.length === 1) {
            process.env.TRIGGER_RUN_TOKEN = reconnectToken;
            response.writeHead(200, {
              "content-type": "text/event-stream",
              "x-stream-version": "v2",
            });
            response.write(
              `event: batch\ndata: ${JSON.stringify({ records: [{ body: JSON.stringify({ type: "text-start", id: "part-1" }), seq_num: 1, timestamp: Date.now() }] })}\n\n`
            );
            // Keeps the first read open until the test lets it end, so the reconnect
            // cannot happen before then.
            if (holdFirstStream) await holdFirstStream;
            if (disconnectStream) setTimeout(() => response.destroy(), 10);
            else response.end();
            return;
          }
          response.writeHead(200, {
            "content-type": "text/event-stream",
            "x-stream-version": "v2",
          });
          response.end(
            `event: batch\ndata: ${JSON.stringify({
              records: [
                {
                  body: "",
                  seq_num: 2,
                  timestamp: Date.now(),
                  headers: [["trigger-control", "turn-complete"]],
                },
              ],
            })}\n\n`
          );
          return;
        default:
          status = 404;
          body = { error: "Not found" };
      }
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    process.env.TRIGGER_API_URL = baseURL;
    process.env.TRIGGER_SECRET_KEY = ROOT_KEY;
    delete process.env.TRIGGER_ACCESS_TOKEN;
    process.env.TRIGGER_RUN_TOKEN = RUN_TOKEN;
  });

  afterEach(async () => {
    // A test that failed before it let the held read end would leave the handler parked.
    releaseHold?.();
    apiClientManager.disable();
    for (const key of ENV_KEYS) {
      const value = previousEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("server-mints public, trigger and batch tokens without a secret key", async () =>
    runInMockTaskContext(async () => {
      delete process.env.TRIGGER_SECRET_KEY;
      const expiresAt = Math.floor(Date.now() / 1000) + 3600;
      const tokens = [
        await auth.createPublicToken({
          scopes: { read: { runs: "run_child" } },
          expirationTime: new Date(expiresAt * 1000),
          realtime: { skipColumns: ["payload"] },
        }),
        await auth.createTriggerPublicToken(["task-one", "task-two"], {
          expirationTime: "2h",
          multipleUse: true,
        }),
        await auth.createBatchTriggerPublicToken("batch-task", {
          expirationTime: expiresAt,
          realtime: { skipColumns: ["output"] },
        }),
      ];

      expect(tokens).toEqual(Array(3).fill("server-minted-token"));
      expect(requests).toEqual(
        [
          {
            scopes: ["read:runs:run_child"],
            expirationTime: expiresAt,
            realtime: { skipColumns: ["payload"] },
          },
          {
            scopes: ["trigger:tasks:task-one", "trigger:tasks:task-two"],
            expirationTime: "2h",
            oneTimeUse: false,
          },
          {
            scopes: ["batchTrigger:tasks:batch-task"],
            expirationTime: expiresAt,
            oneTimeUse: true,
            realtime: { skipColumns: ["output"] },
          },
        ].map((body) => ({
          url: "/api/v1/auth/public-tokens",
          authorization: `Bearer ${RUN_TOKEN}`,
          body,
        }))
      );
    }));

  // Catches: explicit root credentials bypassing server minting despite ambient run credentials.
  it("server-mints all three helpers with an explicit root key despite a default run token", async () =>
    runInMockTaskContext(async () => {
      const tokens = await auth.withAuth({ accessToken: ROOT_KEY }, async () => [
        await auth.createPublicToken({ scopes: { read: { runs: true } } }),
        await auth.createTriggerPublicToken("task-one"),
        await auth.createBatchTriggerPublicToken("task-one", { multipleUse: true }),
      ]);

      expect(tokens).toEqual(Array(3).fill("server-minted-token"));
      expect(requests).toEqual(
        [
          { scopes: ["read:runs"] },
          { scopes: ["trigger:tasks:task-one"], oneTimeUse: true },
          { scopes: ["batchTrigger:tasks:task-one"], oneTimeUse: false },
        ].map((body) => ({
          url: "/api/v1/auth/public-tokens",
          authorization: `Bearer ${ROOT_KEY}`,
          body,
        }))
      );
    }));

  it("preserves explicit additional-key server minting despite a default run token", async () =>
    runInMockTaskContext(async () => {
      await auth.withAuth({ accessToken: ADDITIONAL_KEY }, () =>
        auth.createPublicToken({ scopes: { read: { runs: "run_child" } } })
      );
      expect(requests).toEqual([
        {
          url: "/api/v1/auth/public-tokens",
          authorization: `Bearer ${ADDITIONAL_KEY}`,
          body: { scopes: ["read:runs:run_child"] },
        },
      ]);
    }));

  it.each([
    ["missing scopes", undefined],
    ["empty scopes", {}],
    ["an empty scope group", { read: {} }],
  ])("server-mints a zero-permission token without a root key for %s", async (_label, scopes) =>
    runInMockTaskContext(async () => {
      // Catches: scope-less token creation falling back to an injected root key.
      delete process.env.TRIGGER_SECRET_KEY;
      const token = await auth.createPublicToken(scopes === undefined ? undefined : { scopes });
      expect(requests).toEqual([
        {
          url: "/api/v1/auth/public-tokens",
          authorization: `Bearer ${RUN_TOKEN}`,
          body: { scopes: [] },
        },
      ]);
      expect(token).toBe("server-minted-token");
    })
  );

  it("forwards explicit root-key expiration to the server without changing its units", async () =>
    runInMockTaskContext(async () => {
      await auth.withAuth({ accessToken: ROOT_KEY }, () =>
        auth.createPublicToken({ scopes: { read: { runs: "run_child" } }, expirationTime: "90d" })
      );
      expect(requests).toEqual([
        {
          url: "/api/v1/auth/public-tokens",
          authorization: `Bearer ${ROOT_KEY}`,
          body: { scopes: ["read:runs:run_child"], expirationTime: "90d" },
        },
      ]);
    }));

  it("server-mints scope-less tokens with explicit run and additional credentials", async () =>
    runInMockTaskContext(async () => {
      for (const accessToken of [RUN_TOKEN, ADDITIONAL_KEY]) {
        expect(await auth.withAuth({ accessToken }, () => auth.createPublicToken())).toBe(
          "server-minted-token"
        );
      }
      expect(requests).toEqual(
        [RUN_TOKEN, ADDITIONAL_KEY].map((accessToken) => ({
          url: "/api/v1/auth/public-tokens",
          authorization: `Bearer ${accessToken}`,
          body: { scopes: [] },
        }))
      );
    }));

  it.each([401, 403, 404, 500])(
    "does not fall back from run credentials when minting fails (%s)",
    async (status) =>
      runInMockTaskContext(async () => {
        publicTokenStatus = status;
        const result = auth.withAuth({ requestOptions: { retry: { maxAttempts: 1 } } }, () =>
          auth.createPublicToken({ scopes: { read: { runs: "run_child" } } })
        );
        if (status === 404) {
          await expect(result).rejects.toThrow("Upgrade your self-hosted server");
        } else {
          await expect(result).rejects.toMatchObject({ status });
        }
        expect(requests.map(({ url, authorization }) => ({ url, authorization }))).toEqual([
          { url: "/api/v1/auth/public-tokens", authorization: `Bearer ${RUN_TOKEN}` },
        ]);
      })
  );

  it.each([
    ["default run token", undefined, RUN_TOKEN],
    ["explicit root key", ROOT_KEY, ROOT_KEY],
    ["explicit additional key", ADDITIONAL_KEY, ADDITIONAL_KEY],
  ])("routes AgentChat append and SSE with %s", async (_label, explicitKey, key) =>
    runInMockTaskContext(async () => {
      await auth.withAuth(explicitKey ? { accessToken: explicitKey } : {}, async () => {
        const client = new AgentChat({ agent: "chat-task", id: "chat-test", baseURL });
        const stream = await client.sendMessage("hello");
        expect(await stream.text()).toBe("");
      });

      expect(requests.slice(1).map(({ url, authorization }) => ({ url, authorization }))).toEqual([
        {
          url: "/realtime/v1/sessions/chat-test/in/append",
          authorization: `Bearer ${key}`,
        },
        {
          url: "/realtime/v1/sessions/chat-test/out",
          authorization: `Bearer ${key}`,
        },
      ]);
    })
  );

  it.each(["replacement", "expiry", "explicit", "network"] as const)(
    "resolves AgentChat credentials and telemetry per reconnection (%s)",
    async (mode) =>
      runInMockTaskContext(async () => {
        disconnectStream = mode === "network";
        const [header, payload] = RUN_TOKEN.split(".");
        reconnectToken =
          mode === "expiry"
            ? `${header}.${Buffer.from(JSON.stringify({ token_use: "run", aud: "trigger:api", scopes: ["admin"], exp: 1 })).toString("base64url")}.signature`
            : `${header}.${Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload!, "base64url").toString()), jti: "replacement" })).toString("base64url")}.signature`;
        await auth.withAuth(mode === "explicit" ? { accessToken: ROOT_KEY } : {}, async () => {
          const client = new AgentChat({ agent: "chat-task", id: "chat-test", baseURL });
          const stream = await client.sendMessage("hello");
          await stream.text();
        });
        expect(streamRequests).toEqual(
          mode === "explicit"
            ? [{ authorization: `Bearer ${ROOT_KEY}` }, { authorization: `Bearer ${ROOT_KEY}` }]
            : [
                {
                  authorization: `Bearer ${RUN_TOKEN}`,
                  operation: "subscribeToSessionStream",
                  reason: "selected",
                },
                {
                  authorization: `Bearer ${mode === "expiry" ? ROOT_KEY : reconnectToken}`,
                  operation: "subscribeToSessionStream",
                  reason: mode === "expiry" ? "expired_token" : "selected",
                },
              ]
        );
      })
  );

  it("sends no credential telemetry label on a reconnection whose credential carries none", async () => {
    // Catches: the `.out` fetch resolving its credential headers once, so a reconnection
    // that no longer selects a run token (here: the read finishes after the task context
    // is gone) reports a stale `x-trigger-sdk-*` selection for a credential it never used.
    reconnectToken = RUN_TOKEN;
    holdFirstStream = new Promise<void>((resolve) => (releaseHold = resolve));
    const stream = await runInMockTaskContext(async () => {
      const client = new AgentChat({ agent: "chat-task", id: "chat-test", baseURL });
      const sent = await client.sendMessage("hello");
      await vi.waitFor(() => expect(streamRequests).toHaveLength(1));
      return sent;
    });

    // The task context is gone and the first read is still open: only now may it end
    // and the stream reconnect.
    expect(streamRequests).toHaveLength(1);
    releaseHold!();
    await stream.text();

    expect(streamRequests).toHaveLength(2);
    expect(streamRequests[0]).toEqual({
      authorization: `Bearer ${RUN_TOKEN}`,
      operation: "subscribeToSessionStream",
      reason: "selected",
    });
    expect(streamRequests[1]!.authorization).toBe(`Bearer ${ROOT_KEY}`);
    expect(streamRequests[1]!.operation).toBeUndefined();
    expect(streamRequests[1]!.reason).toBeUndefined();
  });

  it.each([401, 403])("does not escalate AgentChat auth failures (%s)", async (code) =>
    runInMockTaskContext(async () => {
      streamStatus = code;
      const client = new AgentChat({ agent: "chat-task", id: "chat-test", baseURL });
      const stream = await client.sendMessage("hello");
      await expect(stream.text()).rejects.toThrow();
      expect(streamRequests.map((request) => request.authorization)).toEqual([
        `Bearer ${RUN_TOKEN}`,
      ]);
    })
  );

  it.each([
    ["default run token", undefined, RUN_TOKEN, "/api/v1/auth/public-tokens"],
    ["explicit root key", ROOT_KEY, ROOT_KEY, "/api/v1/auth/public-tokens"],
    ["explicit additional key", ADDITIONAL_KEY, ADDITIONAL_KEY, "/api/v1/auth/public-tokens"],
  ])("routes direct chat-start minting with %s", async (_label, explicitKey, key, endpoint) =>
    runInMockTaskContext(async () => {
      const start = chat.createStartSessionAction("chat-task", {
        baseURL,
        tokenTTL: "2h",
        ...(explicitKey ? { apiClient: { accessToken: explicitKey } } : {}),
      });
      const result = await start({ chatId: "chat-test" });

      expect(requests.map(({ url }) => url)).toEqual(["/api/v1/sessions", endpoint]);
      expect(requests[1]?.authorization).toBe(`Bearer ${key}`);
      expect(result.publicAccessToken).toBe("server-minted-token");
      expect(requests[1]?.body).toEqual({
        scopes: ["read:sessions:chat-test", "write:sessions:chat-test"],
        expirationTime: "2h",
      });
    })
  );
});
