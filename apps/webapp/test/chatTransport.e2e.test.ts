/**
 * `TriggerChatTransport`'s append retries and session recreate, driven against
 * the real webapp + Postgres + Redis + s2-lite with real tokens:
 *
 * - a 401 is the webapp's answer to a public token that expired
 * - a 404 is its answer to a session that doesn't exist in this environment
 * - the recreate calls the real `sessions.start`
 * - what landed is read back from `.in` through the API; the one thing `.in`
 *   can't show, what a refused attempt carried, is read off a pass-through
 *   `WireTap` that forwards every request to the webapp unchanged
 *
 * Requires a pre-built webapp: pnpm run build --filter webapp
 */
import type { UIMessage } from "ai";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { sessions } from "@trigger.dev/sdk";
import {
  TriggerChatTransport,
  type ChatSessionPersistedState,
  type ChatTransportEvent,
} from "@trigger.dev/sdk/chat";
import type { SessionStreamTestServer } from "@internal/testcontainers/webapp";
import { startSessionStreamTestServer } from "@internal/testcontainers/webapp";
import {
  createSession,
  mintExpiredToken,
  mintToken,
  outProducer,
  readIn,
  seedChatEnv,
  uniqueChatId,
  withApiClient,
  writeReply,
  type ChatEnv,
} from "./helpers/sdkChat";
import { WireTap } from "./helpers/wireTap";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });

let server: SessionStreamTestServer;
const taps: WireTap[] = [];

beforeAll(async () => {
  server = await startSessionStreamTestServer();
}, 180_000);

afterEach(async () => {
  await Promise.all(taps.splice(0).map((tap) => tap.stop()));
});

afterAll(async () => {
  await server?.stop();
}, 120_000);

const userMessage = (text: string): UIMessage => ({
  id: `m-${text}`,
  role: "user",
  parts: [{ type: "text", text }],
});

async function drain<T>(stream: ReadableStream<T>): Promise<T[]> {
  const out: T[] = [];
  const reader = stream.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      out.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return out;
}

/** What a customer's `startSession` does: start the session through the real API. */
function realStartSession(
  env: ChatEnv,
  started: Array<{ args: unknown; token: string }> = [],
  triggerConfig: Record<string, unknown> = {}
) {
  return async (args: { taskId: string; chatId: string; clientData?: Record<string, unknown> }) =>
    withApiClient(env, env.baseUrl, async () => {
      const session = await sessions.start({
        type: "chat.agent",
        externalId: args.chatId,
        taskIdentifier: args.taskId,
        triggerConfig: { basePayload: { metadata: args.clientData }, ...triggerConfig },
      });
      started.push({ args, token: session.publicAccessToken });
      return {
        publicAccessToken: session.publicAccessToken,
        pendingVersion: session.pendingVersion,
      };
    });
}

async function setup(options: { tapOut?: boolean; ownTap?: boolean } = {}) {
  const env = await seedChatEnv(server);
  const tap = await WireTap.start(env.baseUrl);
  // A test that outlives its own `afterEach` stops its tap itself.
  if (!options.ownTap) taps.push(tap);
  // `.in` goes through the tap; `.out` goes straight to the webapp unless a test
  // needs to see its subscription open.
  const baseURL = ({ endpoint }: { endpoint: string }) =>
    endpoint === "in" || options.tapOut ? tap.url : env.baseUrl;
  return { env, tap, baseURL, chatId: uniqueChatId() };
}

// The four sends that go through the retry wrapper, each resolving true when it worked.
type SendContext = {
  transport: TriggerChatTransport;
  chatId: string;
  env: ChatEnv;
};
const senders: Record<string, (ctx: SendContext) => Promise<boolean>> = {
  sendMessages: async ({ transport, chatId, env }) => {
    const stream = await transport.sendMessages({
      trigger: "submit-message",
      chatId,
      messageId: undefined,
      messages: [userMessage("hi")],
      abortSignal: undefined,
    });
    await writeReply(outProducer(env, chatId), "answer");
    await drain(stream);
    return true;
  },
  sendPendingMessage: ({ transport, chatId }) =>
    transport.sendPendingMessage(chatId, userMessage("steer")),
  stopGeneration: ({ transport, chatId }) => transport.stopGeneration(chatId),
  sendAction: async ({ transport, chatId, env }) => {
    const stream = await transport.sendAction(chatId, { type: "undo" });
    await writeReply(outProducer(env, chatId), "done");
    await drain(stream);
    return true;
  },
};

describe("append retries keep one part id", () => {
  it.each(Object.keys(senders))(
    "%s sends the same X-Part-Id on the append retried after a 401",
    async (name) => {
      // Catches: a refactor that mints the part id inside the retry closure. The 401
      // claimed nothing, so this pair can't append twice; what's pinned is that the id
      // stays stable across attempts, so a retry after an attempt that did land can't
      // append twice.
      const { env, tap, baseURL, chatId } = await setup();
      await createSession(env, chatId);
      const expired = await mintExpiredToken(env, chatId);
      const fresh = await mintToken(env, chatId);
      let refreshes = 0;
      const transport = new TriggerChatTransport({
        task: "my-chat-task",
        baseURL,
        accessToken: async () => {
          refreshes++;
          return fresh;
        },
        sessions: { [chatId]: { publicAccessToken: expired } },
      });

      expect(await senders[name]!({ transport, chatId, env })).toBe(true);

      const appends = tap.appends();
      expect(appends.map((a) => a.status)).toEqual([401, 200]);
      expect(appends[0]!.partId).toBeTruthy();
      expect(appends[1]!.partId).toBe(appends[0]!.partId);
      expect(appends.map((a) => a.authorization)).toEqual([`Bearer ${expired}`, `Bearer ${fresh}`]);
      expect(refreshes).toBe(1);
      expect((await readIn(env, chatId)).map((r) => r.id)).toEqual([appends[0]!.partId]);
    }
  );

  it.each(Object.keys(senders))(
    "%s sends the same X-Part-Id on the append retried after a 404 recreate",
    async (name) => {
      // Catches: the recreate path minting a new part id. The 404 claimed nothing, so
      // this pair can't append twice; what's pinned is that the id stays stable across
      // the recreate, so a retry after an attempt that did land can't append twice.
      const { env, tap, baseURL, chatId } = await setup();
      const valid = await mintToken(env, chatId);
      const started: Array<{ args: unknown; token: string }> = [];
      let refreshes = 0;
      const transport = new TriggerChatTransport({
        task: "my-chat-task",
        baseURL,
        accessToken: async () => {
          refreshes++;
          return valid;
        },
        startSession: realStartSession(env, started),
        // The token is good; the session was never created in this environment.
        sessions: { [chatId]: { publicAccessToken: valid } },
      });

      expect(await senders[name]!({ transport, chatId, env })).toBe(true);

      const appends = tap.appends();
      expect(appends.map((a) => a.status)).toEqual([404, 200]);
      expect(appends[0]!.partId).toBeTruthy();
      expect(appends[1]!.partId).toBe(appends[0]!.partId);
      expect(appends[1]!.authorization).toBe(`Bearer ${started[0]!.token}`);
      expect(started).toHaveLength(1);
      expect(refreshes).toBe(0);
      expect((await readIn(env, chatId)).map((r) => r.id)).toEqual([appends[0]!.partId]);
    }
  );

  describe("the recreate", () => {
    it("starts a session with the task, chat and clientData, drops the stale cursor and retries once", async () => {
      // Catches: losing the recreate in a move, or keeping the stale `.out` cursor
      // that pointed into another environment's stream.
      const { env, tap, baseURL, chatId } = await setup();
      const valid = await mintToken(env, chatId);
      const started: Array<{ args: unknown; token: string }> = [];
      const persisted: Array<ChatSessionPersistedState | null> = [];
      const transport = new TriggerChatTransport({
        task: "my-chat-task",
        baseURL,
        accessToken: () => valid,
        startSession: realStartSession(env, started),
        clientData: { tenant: "t1" },
        sessions: { [chatId]: { publicAccessToken: valid, lastEventId: "40" } },
        onSessionChange: (_chatId, session) => persisted.push(session),
      });

      expect(await transport.sendPendingMessage(chatId, userMessage("hi"))).toBe(true);

      expect(started.map((s) => s.args)).toEqual([
        { taskId: "my-chat-task", chatId, clientData: { tenant: "t1" } },
      ]);
      const row = await server.prisma.session.findFirstOrThrow({
        where: { externalId: chatId, runtimeEnvironmentId: env.envId },
      });
      expect(row.taskIdentifier).toBe("my-chat-task");
      expect(tap.appends().map((a) => a.status)).toEqual([404, 200]);
      expect(tap.appends()[1]!.authorization).toBe(`Bearer ${started[0]!.token}`);
      const last = persisted.at(-1)!;
      expect(last.publicAccessToken).toBe(started[0]!.token);
      expect(last.lastEventId).toBeUndefined();
      expect(transport.getSession(chatId)?.lastEventId).toBeUndefined();
    });

    it("recreates when the refreshed token's retry still 404s", async () => {
      // Catches: the 401 branch giving up after the refresh instead of recreating a
      // session the refreshed token proves is gone.
      const { env, tap, baseURL, chatId } = await setup();
      const expired = await mintExpiredToken(env, chatId);
      const fresh = await mintToken(env, chatId);
      const started: Array<{ args: unknown; token: string }> = [];
      let refreshes = 0;
      const transport = new TriggerChatTransport({
        task: "my-chat-task",
        baseURL,
        accessToken: async () => {
          refreshes++;
          return fresh;
        },
        startSession: realStartSession(env, started),
        sessions: { [chatId]: { publicAccessToken: expired } },
      });

      expect(await transport.sendPendingMessage(chatId, userMessage("hi"))).toBe(true);

      const appends = tap.appends();
      expect(appends.map((a) => a.status)).toEqual([401, 404, 200]);
      expect(appends.map((a) => a.authorization)).toEqual([
        `Bearer ${expired}`,
        `Bearer ${fresh}`,
        `Bearer ${started[0]!.token}`,
      ]);
      expect(new Set(appends.map((a) => a.partId)).size).toBe(1);
      expect(refreshes).toBe(1);
      expect(started).toHaveLength(1);
    });

    it("emits run-pending-version when the recreated session reports a parked run", async () => {
      // Catches: a recreate that drops `pendingVersion`, so the UI never says the run
      // is waiting on a deployment.
      // A production environment, and a session pinned to a deployment that hasn't
      // arrived: the webapp parks the run and says so.
      const env = await seedChatEnv(server, { type: "PRODUCTION" });
      const tap = await WireTap.start(env.baseUrl);
      taps.push(tap);
      const chatId = uniqueChatId();
      const valid = await mintToken(env, chatId);
      const events: ChatTransportEvent[] = [];
      const transport = new TriggerChatTransport({
        task: "my-chat-task",
        baseURL: ({ endpoint }) => (endpoint === "in" ? tap.url : env.baseUrl),
        accessToken: () => valid,
        startSession: realStartSession(env, [], { externalDeploymentId: "dpl_not_yet_deployed" }),
        onEvent: (e) => events.push(e),
        sessions: { [chatId]: { publicAccessToken: valid } },
      });

      await transport.sendPendingMessage(chatId, userMessage("hi"));

      expect(tap.appends().map((a) => a.status)).toEqual([404, 200]);
      // The append that follows also reports the parked run, as a "send" event.
      expect(
        events.filter((e) => e.type === "run-pending-version" && e.source === "start")
      ).toEqual([expect.objectContaining({ chatId, source: "start" })]);
    });

    it("throws the stale-session error, without retrying, when no startSession is configured", async () => {
      // Catches: a 404 with nothing to recreate from turning into a silent retry loop
      // or a generic append error that hides what to fix.
      const { env, tap, baseURL, chatId } = await setup();
      const valid = await mintToken(env, chatId);
      const transport = new TriggerChatTransport({
        task: "my-chat-task",
        baseURL,
        accessToken: () => valid,
        sessions: { [chatId]: { publicAccessToken: valid } },
      });

      await expect(
        transport.sendMessages({
          trigger: "submit-message",
          chatId,
          messageId: undefined,
          messages: [userMessage("hi")],
          abortSignal: undefined,
        })
      ).rejects.toThrow(/startSession/);

      expect(tap.appends().map((a) => a.status)).toEqual([404]);
    });
  });
});

describe("the stop written when an owning send is aborted", () => {
  // The send lands, then the environment's key is rotated, so the public token the
  // transport holds stops verifying (the webapp answers it with a 401), then the
  // send is aborted and useChat's abort writes the stop with that token. Runs once;
  // both tests read it.
  let ran: ReturnType<typeof abortAfterASend> | undefined;
  const scenario = () => (ran ??= abortAfterASend());
  // The tap stays open past the first test, so a retried stop still reaches it.
  let ownedTap: WireTap | undefined;

  afterAll(async () => {
    await ownedTap?.stop();
  });

  async function abortAfterASend() {
    const { env, tap, baseURL, chatId } = await setup({ tapOut: true, ownTap: true });
    ownedTap = tap;
    await createSession(env, chatId);
    const original = await mintToken(env, chatId);
    let refreshes = 0;
    let renewed: string | undefined;
    const transport = new TriggerChatTransport({
      task: "my-chat-task",
      baseURL,
      accessToken: async () => {
        refreshes++;
        return renewed!;
      },
      sessions: { [chatId]: { publicAccessToken: original } },
    });

    const abort = new AbortController();
    const stream = await transport.sendMessages({
      trigger: "submit-message",
      chatId,
      messageId: undefined,
      messages: [userMessage("hi")],
      abortSignal: abort.signal,
    });
    const drained = drain(stream);
    // The subscription is open on the original token before the key changes.
    await vi.waitFor(() => expect(tap.outSubscriptions().map((r) => r.status)).toEqual([200]), {
      timeout: 15_000,
    });

    const rotatedKey = `tr_dev_rotated${Date.now().toString(16)}${chatId.slice(-6)}`;
    await server.prisma.runtimeEnvironment.update({
      where: { id: env.envId },
      data: { apiKey: rotatedKey },
    });
    renewed = await mintToken({ apiKey: rotatedKey, envId: env.envId }, chatId);
    // Poll until the webapp itself refuses the old token.
    await vi.waitFor(
      async () => {
        const res = await fetch(
          `${env.baseUrl}/realtime/v1/sessions/${encodeURIComponent(chatId)}/out/records`,
          { headers: { Authorization: `Bearer ${original}` } }
        );
        expect(res.status).toBe(401);
      },
      { timeout: 15_000, interval: 200 }
    );

    abort.abort();
    await drained;
    const stops = () => tap.appends().filter((a) => a.body?.kind === "stop");
    await vi.waitFor(() => expect(stops()[0]?.status).toBeDefined(), { timeout: 15_000 });
    // The environment's key is the rotated one now, for reading `.in` back.
    const rotated = { ...env, apiKey: rotatedKey };
    return { env: rotated, tap, chatId, original, renewed, refreshes: () => refreshes, stops };
  }

  it("writes the stop with a fresh part id and the session's token", async () => {
    // Catches: the abort path writing no stop, or reusing the send's part id (the
    // server would dedupe the stop away). It also pins the steps the known failure
    // below starts from, so a throw in them can't pass its `it.fails`.
    const { tap, original, stops } = await scenario();

    const appends = tap.appends();
    expect(appends[0]!.body.kind).toBe("message");
    expect(appends[0]!.status).toBe(200);
    expect(stops()[0]!.body).toEqual({ kind: "stop" });
    expect(stops()[0]!.partId).toBeTruthy();
    expect(stops()[0]!.partId).not.toBe(appends[0]!.partId);
    expect(stops()[0]!.authorization).toBe(`Bearer ${original}`);
    expect(stops()[0]!.status).toBe(401);
  });

  it.fails("refreshes the token once on a 401 and lands the stop once", async () => {
    // Catches: the abort path's stop giving up on a 401. The server refuses a 401
    // before it appends anything or claims the part id, so the retry with a refreshed
    // token writes the only stop; without it the stopped turn keeps generating. Today
    // the abort path sends the stop once and drops the error, where stopGeneration
    // retries; this becomes `it` once the abort path retries too.
    const { env, chatId, original, renewed, refreshes, stops } = await scenario();

    await vi.waitFor(() => expect(refreshes()).toBe(1), { timeout: 3_000 });
    // The refused attempt, then the one that lands, under one part id.
    await vi.waitFor(() => expect(stops().map((s) => s.status)).toEqual([401, 200]), {
      timeout: 3_000,
    });
    expect(stops().map((s) => s.authorization)).toEqual([
      `Bearer ${original}`,
      `Bearer ${renewed}`,
    ]);
    expect(stops()[1]!.partId).toBe(stops()[0]!.partId);
    expect((await readIn(env, chatId)).filter((r) => r.body.kind === "stop")).toHaveLength(1);
  });
});
