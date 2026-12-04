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
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { UIMessage, UIMessageChunk } from "ai";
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
  rotateEnvironmentKey,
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

const sendHi = (transport: TriggerChatTransport, chatId: string, abortSignal?: AbortSignal) =>
  transport.sendMessages({
    trigger: "submit-message",
    chatId,
    messageId: undefined,
    messages: [userMessage("hi")],
    abortSignal,
  });

/** Collects a stream's chunks in the background; `done()` says it has ended. */
function collect(stream: ReadableStream<UIMessageChunk>) {
  const chunks: UIMessageChunk[] = [];
  let ended = false;
  const reader = stream.getReader();
  const finished = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }
    } finally {
      ended = true;
    }
  })();
  return { chunks, finished, ended: () => ended };
}

/** A server that answers every request with `status`: a gateway the webapp can't be made to be. */
async function serveStatus(status: number) {
  const server = createServer((_req, res) => {
    res.writeHead(status).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
    close: () => server.close(),
  };
}

/** Sends the same body without a `Content-Length`. */
function streamRequest(init: RequestInit | undefined): RequestInit {
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(String(init?.body)));
      controller.close();
    },
  });
  return { ...init, body, duplex: "half" } as RequestInit;
}

/** Whether a request is a `.in` append of the stop chunk. */
function isStopAppend(init: RequestInit | undefined): boolean {
  if (typeof init?.body !== "string") return false;
  try {
    return JSON.parse(init.body).kind === "stop";
  } catch {
    return false;
  }
}

const deltas = (chunks: UIMessageChunk[]) =>
  chunks.flatMap((c) => (c.type === "text-delta" ? [c.delta] : []));

describe("the stop written when an owning send is aborted", () => {
  const ownedTaps: WireTap[] = [];

  afterAll(async () => {
    await Promise.all(ownedTaps.map((tap) => tap.stop()));
  });

  // The send lands, then the environment's key is rotated, so the public token the
  // transport holds stops verifying (the webapp answers it with a 401), then the
  // send is aborted and useChat's abort writes the stop with that token.
  async function abortAfterASend(
    options: {
      /** Leave the key alone, so the held token stays valid. Default: rotate it. */
      keepKey?: boolean;
      /** Delete the session after the send, so the webapp answers the stop with a 404. */
      deleteSession?: boolean;
      /** Gives the app a `startSession` (the real API) and counts its calls. */
      startCalls?: { count: number };
      /** What the app's `accessToken` answers on its `call`th call; default: the rotated key's token. */
      accessToken?: (call: number, renewed: string, original: string) => string | Promise<string>;
      onSessionChange?: (chatId: string, session: ChatSessionPersistedState | null) => void;
      /** While `active()`, appends other than the stop go to this URL instead of the webapp. */
      detour?: { url: string; active: () => boolean };
      /**
       * While `active()`, an append other than the stop lands on the webapp, its response is
       * dropped, and the app's retry goes to `url` (default: the webapp again): an app's `fetch` that retries
       * after losing a response. With `asStream`, the retry sends the same bytes as a stream
       * body, which carries no `Content-Length`: an app that re-frames a request it retries.
       */
      lostResponse?: { url?: string; asStream?: boolean; active: () => boolean };
      /** While `active()`, holds an append other than the stop until `until`; `onHeld` runs as it is held. */
      hold?: { active: () => boolean; until: Promise<void>; onHeld: () => void };
      /** While true, send non-stop appends without a length so the webapp returns 413. */
      omitAppendLength?: () => boolean;
      /** Runs after the key is rotated, just before the send is aborted. */
      beforeAbort?: (ctx: { transport: TriggerChatTransport; chatId: string }) => Promise<void>;
      /** Close the session after the send, so the webapp answers the stop with a 409. */
      closeSession?: boolean;
      /**
       * Holds the `nth` (1-based) stop request in the app's `fetch` until `until`, before it
       * reaches the webapp; `onHeld` runs as it is held. With `nth` 1 the scenario returns
       * while that first stop is still held, so `stops()` is empty then.
       */
      holdStop?: { nth: number; until: Promise<void>; onHeld: () => void };
      onEvent?: (event: ChatTransportEvent) => void;
    } = {}
  ) {
    // The tap stays open for the whole describe, so a retried stop still reaches it.
    const { env, tap, baseURL, chatId } = await setup({ tapOut: true, ownTap: true });
    ownedTaps.push(tap);
    await createSession(env, chatId);
    const original = await mintToken(env, chatId);
    let calls = 0;
    let renewed = original;
    // The statuses of the stop's responses the transport has been handed.
    const stopResponses: number[] = [];
    // Every stop append the app's `fetch` was asked for, settled once it is answered or fails.
    const stopRequests: Promise<void>[] = [];
    // The app's own `fetch`. A stop's response is read in full before the transport
    // gets it, so what the transport does with it next (a retry, or a recreate through
    // `startSession`) is only promise continuations on a body already in memory.
    let stopsAsked = 0;
    const appFetch = async (url: string, init: RequestInit | undefined): Promise<Response> => {
      if (options.holdStop && isStopAppend(init) && ++stopsAsked === options.holdStop.nth) {
        options.holdStop.onHeld();
        await options.holdStop.until;
      }
      if (options.hold?.active() && url.endsWith("/in/append") && !isStopAppend(init)) {
        options.hold.onHeld();
        await options.hold.until;
      }
      if (options.lostResponse?.active() && url.endsWith("/in/append") && !isStopAppend(init)) {
        const first = await fetch(url, init);
        // A refused attempt (the stale token's 401) is the answer; one that landed is lost.
        if (!first.ok) return first;
        await first.arrayBuffer();
        const retry = options.lostResponse.asStream ? streamRequest(init) : init;
        return fetch(options.lostResponse.url ?? url, retry);
      }
      if (options.omitAppendLength?.() && url.endsWith("/in/append") && !isStopAppend(init)) {
        return fetch(url, streamRequest(init));
      }
      if (options.detour?.active() && url.endsWith("/in/append") && !isStopAppend(init)) {
        return fetch(options.detour.url, init);
      }
      const response = await fetch(url, init);
      if (!isStopAppend(init)) return response;
      const delivered = new Response(await response.arrayBuffer(), {
        status: response.status,
        headers: response.headers,
      });
      stopResponses.push(response.status);
      return delivered;
    };
    const transport = new TriggerChatTransport({
      task: "my-chat-task",
      baseURL,
      accessToken: async () => {
        const call = ++calls;
        return options.accessToken ? options.accessToken(call, renewed, original) : renewed;
      },
      fetch: (url, init) => {
        const answered = appFetch(url, init);
        if (isStopAppend(init)) {
          stopRequests.push(
            answered.then(
              () => {},
              () => {}
            )
          );
        }
        return answered;
      },
      ...(options.startCalls
        ? {
            startSession: (args: Parameters<ReturnType<typeof realStartSession>>[0]) => {
              options.startCalls!.count++;
              return realStartSession(env)(args);
            },
          }
        : {}),
      sessions: { [chatId]: { publicAccessToken: original } },
      ...(options.onSessionChange ? { onSessionChange: options.onSessionChange } : {}),
      ...(options.onEvent ? { onEvent: options.onEvent } : {}),
    });

    const abort = new AbortController();
    const stream = await sendHi(transport, chatId, abort.signal);
    const drained = drain(stream);
    // The subscription is open on the original token before anything changes.
    await vi.waitFor(() => expect(tap.outSubscriptions().map((r) => r.status)).toEqual([200]), {
      timeout: 15_000,
    });

    let rotated: ChatEnv = env;
    if (!options.keepKey) {
      const rotation = await rotateEnvironmentKey(env, chatId, original);
      rotated = rotation.env;
      renewed = rotation.renewed;
    }
    if (options.deleteSession) {
      await server.prisma.session.deleteMany({
        where: { externalId: chatId, runtimeEnvironmentId: env.envId },
      });
    }

    if (options.closeSession) {
      await server.prisma.session.updateMany({
        where: { externalId: chatId, runtimeEnvironmentId: env.envId },
        data: { closedAt: new Date(), closedReason: "done" },
      });
    }

    await options.beforeAbort?.({ transport, chatId });
    abort.abort();
    await drained;
    const stops = () => tap.appends().filter((a) => a.body?.kind === "stop");
    // A held first stop has not reached the wire yet.
    if (options.holdStop?.nth !== 1) {
      await vi.waitFor(() => expect(stops()[0]?.status).toBeDefined(), { timeout: 15_000 });
    }
    // Settles the pending stop, then sends a request after the one under test and waits for
    // its answer, so what a stray stop or retry would have written has reached the wire
    // by then. The stop is settled first because the request's own answer says nothing
    // about it: a retry that reaches the wire after that answer would be read as no retry.
    // The renewal a stop waits on resumes as promise continuations, so once a turn of the
    // event loop has run after it was released, the stop has either given up or handed its
    // retry to the app's `fetch`; waiting on the stop requests then covers the retry
    // itself, however late it reaches the wire. The request goes through a transport of its
    // own, with the renewed token: a steering message on the transport under test counts
    // as a send there, and would make the stop give up whatever the send under test did.
    const flush = async () => {
      await new Promise((resolve) => setImmediate(resolve));
      await Promise.all(stopRequests);
      return new TriggerChatTransport({
        task: "my-chat-task",
        baseURL,
        accessToken: async () => renewed,
        sessions: { [chatId]: { publicAccessToken: renewed } },
      }).sendPendingMessage(chatId, userMessage("flush"));
    };
    return {
      flush,
      // The environment under the key it has now, for reading `.in` back.
      env: rotated,
      tap,
      transport,
      chatId,
      original,
      renewed,
      calls: () => calls,
      stops,
      stopResponses,
    };
  }

  /**
   * Resolves once the transport has been handed the stop's responses with these
   * statuses, and has run what follows from the last one. That is only promise
   * continuations on a buffered body, so one turn of the event loop after it, nothing
   * the transport is going to do about the stop is left: a recreate calls
   * `startSession` in that chain.
   */
  async function stopHandled(stopResponses: number[], statuses: number[]) {
    await vi.waitFor(() => expect(stopResponses).toEqual(statuses), { timeout: 3_000 });
    await new Promise((resolve) => setImmediate(resolve));
  }

  /**
   * The abort's stop waits on its token renewal (the app's first `accessToken` call, held),
   * `later` runs while it waits, then the renewal is released. Resolves once a request
   * sent after the release has been answered, so a stray stop would have reached the wire.
   */
  async function stopOutlastedBy(
    options: Parameters<typeof abortAfterASend>[0],
    later: (ctx: { transport: TriggerChatTransport; chatId: string; env: ChatEnv }) => Promise<void>
  ) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const scenario = await abortAfterASend({
      ...options,
      accessToken: async (call, renewed, original) => {
        if (call === 1) await gate;
        return options?.accessToken ? options.accessToken(call, renewed, original) : renewed;
      },
    });
    await vi.waitFor(() => expect(scenario.calls()).toBe(1));
    await later(scenario);
    release();
    // A session the test deleted refuses this too: only the wire matters here.
    await scenario.flush().catch(() => {});
    return scenario;
  }

  // Runs once; the two tests below read it.
  let ran: ReturnType<typeof abortAfterASend> | undefined;
  const scenario = () => (ran ??= abortAfterASend());

  it("writes the stop with a fresh part id and the session's token", async () => {
    // Catches: the abort path writing no stop, or reusing the send's part id (the
    // server would dedupe the stop away). It also pins the steps the test below
    // starts from, so a throw in them can't hide behind it.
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

  it("refreshes the token once on a 401 and lands the stop once", async () => {
    // Catches: the abort path's stop giving up on a 401. The server refuses a 401
    // before it appends anything or claims the part id, so the retry with a refreshed
    // token writes the only stop; without it the stopped turn keeps generating.
    const { env, chatId, original, renewed, calls, stops } = await scenario();

    await vi.waitFor(() => expect(calls()).toBe(1), { timeout: 3_000 });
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

  it("gives up after one renewal when the renewed token is refused too", async () => {
    // Catches: a stop whose renewed token is refused again looping on `accessToken`,
    // or retrying a second time.
    const { flush, chatId, env, calls, stops } = await abortAfterASend({
      // The app hands back the token the webapp already refuses.
      accessToken: (_call, _renewed, original) => original,
    });

    await vi.waitFor(() => expect(stops().map((s) => s.status)).toEqual([401, 401]), {
      timeout: 3_000,
    });
    // Only the stop renewed; the flush runs on a transport of its own.
    expect(calls()).toBe(1);
    await flush();

    expect(stops()).toHaveLength(2);
    expect((await readIn(env, chatId)).filter((r) => r.body.kind === "stop")).toEqual([]);
  });

  it.each(["sendMessages", "sendAction", "sendPendingMessage"])(
    "does not stop the next reply when its renewal outlasts a newer %s",
    async (sender) => {
      // Catches: the stop retried after the user sent the next message, as a message, as an
      // action or as a steering message. The agent's stop listener aborts whatever turn is
      // running (a stop carries no turn id), so the stale stop lands during the next reply
      // (or the steered one) and cancels it.
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const { flush, transport, chatId, env, calls, stops } = await abortAfterASend({
        // Only the stop's renewal waits; the next send renews on its own.
        accessToken: async (call, renewed) => {
          if (call === 1) await gate;
          return renewed;
        },
      });
      await vi.waitFor(() => expect(calls()).toBe(1));

      // The newer send finishes its reply while the stop's renewal is still held.
      await senders[sender]({ transport, chatId, env });
      release();
      await flush();

      // No second stop on the wire, landed or not, and none on `.in` after the newer send.
      expect(stops().map((s) => s.status)).toEqual([401]);
      const records = await readIn(env, chatId);
      expect(records.filter((r) => r.body.kind === "stop")).toEqual([]);
      expect(records).toHaveLength(3);
    }
  );

  it.each(["sendMessages", "sendAction"])(
    "gives up the stop when the newer %s is refused with a 413",
    async (sender) => {
      // A 413 does not prove that no turn started: an earlier attempt could have landed.
      // Use a small body without a length to avoid a reset during a large upload.
      let refuse = false;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const { flush, transport, chatId, env, calls, stops } = await abortAfterASend({
        accessToken: async (call, renewed) => {
          if (call === 1) await gate;
          return renewed;
        },
        omitAppendLength: () => refuse,
      });
      await vi.waitFor(() => expect(calls()).toBe(1));

      refuse = true;
      const refused =
        sender === "sendMessages"
          ? sendHi(transport, chatId)
          : transport.sendAction(chatId, { type: "undo" });
      await expect(refused).rejects.toMatchObject({ status: 413 });
      release();
      await flush();

      expect(stops().map((s) => s.status)).toEqual([401]);
      expect((await readIn(env, chatId)).filter((r) => r.body.kind === "stop")).toEqual([]);
    }
  );

  it("does not stop the next reply when a send in flight at the abort is refused after it", async () => {
    // Catches: taking a failed send's count back so that, while the stop waits on its
    // renewal, the next send counts the same number again and the stop takes it for the
    // turn it was written for, then lands during that reply and cancels it.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let releaseP!: () => void;
    const hold = new Promise<void>((resolve) => (releaseP = resolve));
    let holding = false;
    let refuse = false;
    let heldP!: () => void;
    const pHeld = new Promise<void>((resolve) => (heldP = resolve));
    let refused!: Promise<unknown>;
    const { flush, transport, chatId, env, calls, stops } = await abortAfterASend({
      // The stop's renewal waits; the refused send's own renewal does not.
      accessToken: async (call, renewed) => {
        if (call === 1) await gate;
        return renewed;
      },
      hold: {
        active: () => holding,
        until: hold,
        onHeld: () => {
          holding = false;
          heldP();
        },
      },
      omitAppendLength: () => refuse,
      beforeAbort: async ({ transport, chatId }) => {
        // Counted, and on its way, when the turn is aborted.
        refuse = true;
        holding = true;
        refused = sendHi(transport, chatId);
        refused.catch(() => {});
        await pHeld;
      },
    });
    await vi.waitFor(() => expect(calls()).toBe(1));

    // The server refuses it, then the next message lands and is answered, with the stop's
    // renewal still held.
    releaseP();
    await expect(refused).rejects.toMatchObject({ status: 413 });
    refuse = false;
    await senders.sendMessages!({ transport, chatId, env });
    release();
    await flush();

    expect(stops().map((s) => s.status)).toEqual([401]);
    const records = await readIn(env, chatId);
    expect(records.filter((r) => r.body.kind === "stop")).toEqual([]);
    expect(records).toHaveLength(3);
  });

  it("gives up the stop when the newer send's append landed but its retry is refused", async () => {
    // Catches: the stop going out because the last attempt of the newer send got a 4xx, when
    // an earlier attempt of it landed and lost its response (an app's `fetch` that retries):
    // the stop would cancel the reply that attempt started. No status proves nothing landed.
    // The webapp answers a retry of a landed append with a 200 and no new record, so this
    // server stands in for a refusal on the retry.
    const refusal = await serveStatus(429);
    try {
      let lost = false;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const { flush, transport, chatId, env, calls, stops } = await abortAfterASend({
        accessToken: async (call, renewed) => {
          if (call === 1) await gate;
          return renewed;
        },
        lostResponse: { url: refusal.url, active: () => lost },
      });
      await vi.waitFor(() => expect(calls()).toBe(1));

      lost = true;
      await expect(
        transport.sendMessages({
          trigger: "submit-message",
          chatId,
          messageId: undefined,
          messages: [userMessage("again")],
          abortSignal: undefined,
        })
      ).rejects.toMatchObject({ status: 429 });
      lost = false;
      release();
      await flush();

      expect(stops().map((s) => s.status)).toEqual([401]);
      const records = await readIn(env, chatId);
      expect(records.filter((r) => r.body.kind === "stop")).toEqual([]);
      // The message that landed is on `.in`, though its send failed.
      expect(records.map((r) => r.body.kind)).toEqual(["message", "message", "message"]);
    } finally {
      refusal.close();
    }
  });

  it("gives up the stop when the newer send's landed append is retried without a length and refused with a 413", async () => {
    // Catches: a 413 taken as proof that nothing landed, so the stop goes out after an append
    // that did land and cancels the newer reply. The append route answers 413 as well when a
    // request carries no `Content-Length` (an app's `fetch` that re-frames a retry as a
    // stream, or a proxy), and then an earlier attempt may have landed already.
    let lost = false;
    const { env, chatId, tap, stops } = await stopOutlastedBy(
      { lostResponse: { asStream: true, active: () => lost } },
      async ({ transport, chatId }) => {
        lost = true;
        await expect(
          transport.sendMessages({
            trigger: "submit-message",
            chatId,
            messageId: undefined,
            messages: [userMessage("again")],
            abortSignal: undefined,
          })
        ).rejects.toMatchObject({ status: 413 });
        lost = false;
      }
    );

    // The webapp's own answers: the first send; the follow-up's attempt with the rotated
    // key's token (401), the one that landed after the renewal (200), and its retry (413).
    const sends = tap.appends().filter((a) => a.body?.kind !== "stop");
    expect(sends.slice(0, 4).map((a) => a.status)).toEqual([200, 401, 200, 413]);
    expect(stops().map((s) => s.status)).toEqual([401]);
    const records = await readIn(env, chatId);
    expect(records.filter((r) => r.body.kind === "stop")).toEqual([]);
    // The follow-up that landed is on `.in`, though its send failed.
    expect(records.filter((r) => r.body.kind === "message")).toHaveLength(3);
  });

  // A later send that fails after a stop is pending, and what each outcome does to that stop.
  // This table holds the outcomes only it covers; the rest have a test of their own, which
  // also reads the wire: 413 for a missing length, 429 after a lost response, and 502.
  it.each([
    {
      name: "a 401 that its renewed token gets again",
      // The stop's renewal is the first `accessToken` call; this send's is the second.
      refusedToken: true,
      rejects: { status: 401 },
    },
    // The webapp answers an append to a missing session with a 404, and the transport,
    // having no `startSession` to recreate it with, throws its stale-session error.
    { name: "a 404", deleteSession: true, rejects: { message: /startSession/ } },
    // The webapp can't be made to answer this, so a server that is gone stands in for it.
    { name: "a network error", unreachable: true, rejects: { name: "TypeError" } },
  ] as Array<{
    name: string;
    refusedToken?: boolean;
    deleteSession?: boolean;
    unreachable?: boolean;
    rejects: Record<string, unknown>;
  }>)("never lets the pending stop go out when a later send fails with $name", async (row) => {
    // Catches: a failure status read as proof that no turn started, so the stop goes out
    // after a later send whose attempt may have landed and cancels its reply. Whatever
    // the outcome, once a later send has started the stop gives up: losing a stop is the
    // safe side. No agent runs here, so "keeps running" is read off the wire: the
    // messages that landed are answered 200 and no stop follows them.
    const standIn = row.unreachable ? await serveStatus(200) : undefined;
    // A server that is gone by the time the send reaches it.
    standIn?.close();
    try {
      let live = false;
      const { tap, stops } = await stopOutlastedBy(
        {
          detour: standIn && { url: standIn.url, active: () => live },
          accessToken: row.refusedToken
            ? (call, renewed, original) => (call === 2 ? original : renewed)
            : undefined,
        },
        async ({ transport, chatId, env }) => {
          if (row.deleteSession) {
            await server.prisma.session.deleteMany({
              where: { externalId: chatId, runtimeEnvironmentId: env.envId },
            });
          }
          live = true;
          await expect(
            transport.sendMessages({
              trigger: "submit-message",
              chatId,
              messageId: undefined,
              messages: [userMessage("again")],
              abortSignal: undefined,
            })
          ).rejects.toMatchObject(row.rejects);
          live = false;
        }
      );

      expect(stops().map((s) => s.status)).toEqual([401]);
      const landed = tap.appends().filter((a) => a.body?.kind === "message" && a.status === 200);
      // The first send and the flush (refused when the session is gone): no later send landed.
      expect(landed).toHaveLength(row.deleteSession ? 1 : 2);
    } finally {
      standIn?.close();
    }
  });

  it("answers a retried append that already landed with a 200 and no new record", async () => {
    // Catches: the answer to a duplicate part id turning into a 4xx, which the stop's
    // give-up rule would then have to read as "landed, then refused".
    let lost = false;
    const { transport, chatId, env, tap, calls } = await abortAfterASend({
      lostResponse: { active: () => lost },
    });
    await vi.waitFor(() => expect(calls()).toBe(1));

    lost = true;
    const abort = new AbortController();
    await sendHi(transport, chatId, abort.signal);
    lost = false;
    abort.abort();

    const sends = tap.appends().filter((a) => a.body?.kind === "message");
    // The last two are the follow-up's landed attempt and its retry, under one part id.
    expect(sends.slice(-2).map((a) => a.status)).toEqual([200, 200]);
    expect(sends.at(-1)!.partId).toBe(sends.at(-2)!.partId);
    expect((await readIn(env, chatId)).filter((r) => r.body.kind === "message")).toHaveLength(2);
  });

  it("still gives up the stop when the newer send fails with a 502, as that append may have landed", async () => {
    // Catches: a 5xx from a gateway in front of the append being taken for a refusal, so
    // the stop lands after an append that did, cancelling the turn it started.
    // The webapp can't answer an append with a 5xx, so this server stands in for a gateway
    // failure: it tests how a 502 is treated, not an append that landed behind a proxy.
    const gateway = await serveStatus(502);
    try {
      let diverted = false;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const { flush, transport, chatId, env, calls, stops } = await abortAfterASend({
        accessToken: async (call, renewed) => {
          if (call === 1) await gate;
          return renewed;
        },
        detour: { url: gateway.url, active: () => diverted },
      });
      await vi.waitFor(() => expect(calls()).toBe(1));

      diverted = true;
      await expect(
        transport.sendMessages({
          trigger: "submit-message",
          chatId,
          messageId: undefined,
          messages: [userMessage("again")],
          abortSignal: undefined,
        })
      ).rejects.toMatchObject({ status: 502 });
      diverted = false;
      release();
      await flush();

      expect(stops().map((s) => s.status)).toEqual([401]);
      expect((await readIn(env, chatId)).filter((r) => r.body.kind === "stop")).toEqual([]);
    } finally {
      gateway.close();
    }
  });

  it.each([
    { name: "a 404", keepKey: true, statuses: [404] },
    { name: "a 401, then a 404 after its renewal", keepKey: false, statuses: [401, 404] },
  ])("does not start a session when the stop meets $name", async ({ keepKey, statuses }) => {
    // Catches: the abort-path stop recreating a missing session through the app's
    // `startSession`, which starts a fresh agent when the user only asked to stop.
    const startCalls = { count: 0 };
    const { stops, stopResponses } = await abortAfterASend({
      keepKey,
      deleteSession: true,
      startCalls,
    });

    await stopHandled(stopResponses, statuses);

    expect(startCalls.count).toBe(0);
    expect(stops().map((s) => s.status)).toEqual(statuses);
  });

  it("gives up quietly when the session was replaced while its token was renewing", async () => {
    // Catches: the stop's renewal storing and publishing its token on the replaced
    // session's state, then sending the stop to the chat the app has moved on from.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const published: Array<string | undefined> = [];
    const { flush, transport, chatId, env, renewed, calls, stops } = await abortAfterASend({
      accessToken: async (_call, token) => {
        await gate;
        return token;
      },
      onSessionChange: (_id, session) => published.push(session?.publicAccessToken),
    });
    await vi.waitFor(() => expect(calls()).toBe(1));
    const replacement = await mintToken(env, chatId, "2h");
    transport.setSession(chatId, { publicAccessToken: replacement });
    release();
    await flush();

    expect(stops().map((s) => s.status)).toEqual([401]);
    expect(published).not.toContain(renewed);
    expect(transport.getSession(chatId)?.publicAccessToken).toBe(replacement);
    expect((await readIn(env, chatId)).filter((r) => r.body.kind === "stop")).toEqual([]);
  });

  it("does not stop the next reply when the app starts a send as the stop's renewed token is published", async () => {
    // Catches: the stop checking it is current only before it publishes its renewed token,
    // so a send the app's `onSessionChange` starts on that very publish counts after the
    // check and the stop still goes out, cancelling the reply it just asked for.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let renewedToken: string | undefined;
    let steerWith: TriggerChatTransport | undefined;
    let steering: Promise<boolean> | undefined;
    let started = false;
    const { flush, transport, chatId, env, renewed, calls, stops } = await abortAfterASend({
      accessToken: async (call, token) => {
        if (call === 1) await gate;
        return token;
      },
      onSessionChange: (id, session) => {
        if (started || !renewedToken || session?.publicAccessToken !== renewedToken) return;
        started = true;
        steering = steerWith!.sendPendingMessage(id, userMessage("steer"));
      },
    });
    await vi.waitFor(() => expect(calls()).toBe(1));
    renewedToken = renewed;
    steerWith = transport;
    release();
    await vi.waitFor(() => expect(steering).toBeDefined(), { timeout: 3_000 });
    expect(await steering).toBe(true);
    await flush();

    expect(stops().map((s) => s.status)).toEqual([401]);
    const records = await readIn(env, chatId);
    expect(records.filter((r) => r.body.kind === "stop")).toEqual([]);
    expect(records).toHaveLength(3);
  });

  it.each([
    { name: "first attempt", keepKey: true, nth: 1, statuses: [409] },
    { name: "retry after its renewal", keepKey: false, nth: 2, statuses: [401, 409] },
  ])(
    "does not close the session the app put in place of the one its $name was sent for",
    async ({ keepKey, nth, statuses }) => {
      // Catches: the stop's 409 marking the replaced state closed after `setSession`, so a
      // `session-closed` event fires on a session still open, and `onSessionChange` gets the old
      // token with `closed: true` after the replacement, which an app that persists it stores
      // over the new session.
      let release!: () => void;
      const until = new Promise<void>((resolve) => (release = resolve));
      let held = false;
      const events: ChatTransportEvent[] = [];
      const published: Array<ChatSessionPersistedState | null> = [];
      const { transport, chatId, env, stopResponses } = await abortAfterASend({
        keepKey,
        closeSession: true,
        holdStop: { nth, until, onHeld: () => (held = true) },
        onEvent: (event) => events.push(event),
        onSessionChange: (_id, session) => published.push(session),
      });
      await vi.waitFor(() => expect(held).toBe(true), { timeout: 15_000 });

      const replacement = await mintToken(env, chatId, "2h");
      transport.setSession(chatId, { publicAccessToken: replacement });
      const publishedBefore = published.length;
      release();
      await stopHandled(stopResponses, statuses);

      expect(events.filter((e) => e.type === "session-closed")).toEqual([]);
      expect(published.slice(publishedBefore).filter((s) => s?.closed)).toEqual([]);
    }
  );
});

describe("when the saved token has expired", () => {
  // An answered message on `.in` (seq 0, its reply and a boundary carrying that
  // cursor), the key rotated when `rotate()` runs, and a transport holding the
  // token from before it, so the webapp refuses it with a real 401.
  async function prepare(
    options: {
      accessToken?: (call: number, renewed: string, original: string) => string | Promise<string>;
      /** Rotate the key when the first `.out/records` read is about to go out. */
      rotateAtFirstRecordsRead?: boolean;
    } = {}
  ) {
    const { env, tap, baseURL, chatId } = await setup({ tapOut: true });
    await createSession(env, chatId);
    const original = await mintToken(env, chatId);
    let rotation: ReturnType<typeof rotateEnvironmentKey> | undefined;
    const rotate = () => (rotation ??= rotateEnvironmentKey(env, chatId, original));
    let calls = 0;
    const transport = new TriggerChatTransport({
      task: "my-chat-task",
      baseURL,
      accessToken: async () => {
        const call = ++calls;
        const { renewed } = await rotate();
        return options.accessToken ? options.accessToken(call, renewed, original) : renewed;
      },
      // The app's own `fetch`: holds the first records read until the key is rotated, as
      // the token would expire between the append that landed and the read.
      fetch: async (url, init) => {
        if (options.rotateAtFirstRecordsRead && url.includes("/out/records")) await rotate();
        return fetch(url, init);
      },
      sessions: { [chatId]: { publicAccessToken: original } },
    });

    expect(await transport.sendPendingMessage(chatId, userMessage("first"))).toBe(true);
    const producer = outProducer(env, chatId);
    const answered = await writeReply(producer, "first answer", undefined, 0);
    expect((await readIn(env, chatId)).map((r) => r.seqNum)).toEqual([0]);
    return {
      env,
      tap,
      transport,
      chatId,
      original,
      producer,
      answeredBoundary: answered.boundary,
      rotate,
      calls: () => calls,
    };
  }

  const reads = (tap: WireTap) => tap.outRecordReads().map((r) => [r.status, r.authorization]);

  it("renews once and streams the reply live when the turn-start lookup is refused", async () => {
    // Catches: the lookup on `.out/records` using the expired token with no renewal, so
    // it fails and the stream holds the reply back until the turn ends instead of
    // streaming it from the located turn start.
    const { env, tap, transport, chatId, original, producer, answeredBoundary, rotate, calls } =
      await prepare({ rotateAtFirstRecordsRead: true });

    const sent = collect(await sendHi(transport, chatId));
    // The reply is on `.out` and its boundary is not: only a live stream has it now.
    await producer.appendData({ type: "text-start", id: "r" }, "r-s");
    await producer.appendData({ type: "text-delta", id: "r", delta: "streamed" }, "r-d");
    await vi.waitFor(() => expect(deltas(sent.chunks)).toEqual(["streamed"]), { timeout: 10_000 });
    await producer.appendData({ type: "text-end", id: "r" }, "r-e");
    await producer.appendTurnComplete(undefined, 1);
    await sent.finished;

    const { renewed } = await rotate();
    expect(calls()).toBe(1);
    expect(reads(tap).slice(0, 2)).toEqual([
      [401, `Bearer ${original}`],
      [200, `Bearer ${renewed}`],
    ]);
    // Streamed from the located turn start: the boundary of the answered message.
    expect(tap.outSubscriptions()[0]!.headers["last-event-id"]).toBe(String(answeredBoundary));
    void env;
  });

  it("gives up after one renewal when the lookup is refused again, and the reply still arrives", async () => {
    // Catches: a lookup whose renewed token is refused too renewing again, and again, until
    // its deadline, so every send holds the reply back for seconds on an app that hands
    // out a stale token.
    const { tap, transport, chatId, original, producer } = await prepare({
      rotateAtFirstRecordsRead: true,
      // The app's first answer is the token the webapp already refuses; later ones are good.
      accessToken: (call, renewed, stale) => (call === 1 ? stale : renewed),
    });

    const sent = collect(await sendHi(transport, chatId));
    await vi.waitFor(() => expect(reads(tap).length).toBeGreaterThanOrEqual(2), {
      timeout: 5_000,
    });
    // The renewal came back with the same refused token: one retry, then it stops.
    expect(reads(tap)).toEqual([
      [401, `Bearer ${original}`],
      [401, `Bearer ${original}`],
    ]);

    await producer.appendData({ type: "text-start", id: "r" }, "r-s");
    await producer.appendData({ type: "text-delta", id: "r", delta: "streamed" }, "r-d");
    await producer.appendData({ type: "text-end", id: "r" }, "r-e");
    await producer.appendTurnComplete(undefined, 1);
    await sent.finished;

    // The reply was held to its boundary: the earlier answer is not in it.
    expect(deltas(sent.chunks)).toEqual(["streamed"]);
    expect(reads(tap)).toHaveLength(2);
  });

  it("ends the lookup at once when the send is aborted while its renewal is pending", async () => {
    // Catches: a turn-start lookup waiting out a stalled `accessToken` for its whole
    // deadline after the caller aborted, so a stop pressed in that window hangs the send.
    const { transport, chatId, calls } = await prepare({
      rotateAtFirstRecordsRead: true,
      accessToken: () => new Promise<string>(() => {}),
    });

    const abort = new AbortController();
    let settled = false;
    const sending = sendHi(transport, chatId, abort.signal).finally(() => (settled = true));
    await vi.waitFor(() => expect(calls()).toBe(1), { timeout: 5_000 });
    expect(settled).toBe(false);

    abort.abort();
    // Well inside the lookup's own 3 s deadline, which it would otherwise wait out.
    await vi.waitFor(() => expect(settled).toBe(true), { timeout: 1_500, interval: 50 });
    const sent = collect(await sending);
    await sent.finished;
    expect(sent.chunks).toEqual([]);
  });

  it("renews once and returns the turn when its read-back is refused", async () => {
    // Catches: the read-back of a dropped turn using the expired token with no renewal,
    // so it returns no chunks and that reply ends empty.
    const { env, tap, transport, chatId, original, producer, rotate, calls } = await prepare();
    const sent = collect(await sendHi(transport, chatId));
    await vi.waitFor(() => expect(tap.outSubscriptions().map((r) => r.status)).toEqual([200]), {
      timeout: 15_000,
    });
    const { renewed } = await rotate();

    // The agent answers the first message's turn, then folds this send's message in:
    // the stream drops the turn as another's, and reads it back at its boundary.
    await producer.appendTurnStart(0);
    await producer.appendData({ type: "text-start", id: "d" }, "d-s");
    await producer.appendData({ type: "text-delta", id: "d", delta: "dropped" }, "d-d");
    await producer.appendData({ type: "text-end", id: "d" }, "d-e");
    await producer.appendTurnComplete(undefined, 1);
    await sent.finished;

    expect(deltas(sent.chunks)).toEqual(["dropped"]);
    expect(calls()).toBe(1);
    const refused = tap.outRecordReads().filter((r) => r.status === 401);
    expect(refused.map((r) => r.authorization)).toEqual([`Bearer ${original}`]);
    expect(tap.outRecordReads().at(-1)).toEqual({
      status: 200,
      authorization: `Bearer ${renewed}`,
    });
    void env;
  });

  it("completes with what it has when the read-back's renewal never answers", async () => {
    // Catches: a read-back refused for its token waiting on a stalled `accessToken` with
    // no deadline and no abort, so the chat stays streaming for good.
    const { tap, transport, chatId, producer, rotate, calls } = await prepare({
      accessToken: () => new Promise<string>(() => {}),
    });
    const sent = collect(await sendHi(transport, chatId));
    await vi.waitFor(() => expect(tap.outSubscriptions().map((r) => r.status)).toEqual([200]), {
      timeout: 15_000,
    });
    await rotate();

    await producer.appendTurnStart(0);
    await producer.appendData({ type: "text-start", id: "d" }, "d-s");
    await producer.appendData({ type: "text-delta", id: "d", delta: "dropped" }, "d-d");
    await producer.appendData({ type: "text-end", id: "d" }, "d-e");
    await producer.appendTurnComplete(undefined, 1);

    // No abort: the read-back gives up by itself, within its deadline.
    await vi.waitFor(() => expect(sent.ended()).toBe(true), { timeout: 6_000, interval: 100 });
    expect(deltas(sent.chunks)).toEqual([]);
    expect(calls()).toBe(1);
  });
});

// The app's `accessToken`, `startSession` and `fetch` are called as methods of the transport,
// so one declared with `function` sees the transport as `this`. A real expired token is a 401
// and a real missing session is a 404.
describe("the app's callbacks are called with the transport as this", () => {
  it("startSession, when a real 404 on an append recreates the session", async () => {
    // Catches: the transport's session ports calling the app's `startSession` as a bare
    // function, so a `function` callback sees `this` as undefined on the recreate path.
    const { env, tap, baseURL, chatId } = await setup();
    // The token is good; the session was never created in this environment.
    const valid = await mintToken(env, chatId);
    const receivers: unknown[] = [];
    const transport: TriggerChatTransport = new TriggerChatTransport({
      task: "my-chat-task",
      baseURL,
      accessToken: async () => valid,
      startSession: async function (args) {
        receivers.push(this);
        return realStartSession(env)(args);
      },
      sessions: { [chatId]: { publicAccessToken: valid } },
    });

    expect(await transport.sendPendingMessage(chatId, userMessage("hi"))).toBe(true);

    expect(tap.appends().map((a) => a.status)).toEqual([404, 200]);
    expect(receivers).toHaveLength(1);
    expect(receivers[0]).toBe(transport);
  });

  // A callable whose own `bind` is shadowed (a Proxy, or a function with `bind` reassigned) still
  // works as a method call: the transport never goes through `.bind`, as `main` did not.
  it("startSession with its own bind shadowed, on a real 404 recreate and on a first start", async () => {
    // Catches: the session ports binding the app's `startSession` (`fn.bind(transport)`), so a
    // callable with a shadowed `bind` throws on the recreate before it is called and the append
    // is never retried. The first-start half pins what the base already did (`doStart` calls it
    // as a method), so a `.bind` added there is caught too.
    const { env, tap, baseURL, chatId } = await setup();
    const valid = await mintToken(env, chatId);
    const receivers: unknown[] = [];
    const startSession = Object.assign(
      async function (
        this: unknown,
        args: { taskId: string; chatId: string; clientData?: Record<string, unknown> }
      ) {
        receivers.push(this);
        return realStartSession(env)(args);
      },
      {
        bind: () => {
          throw new Error("bind called");
        },
      }
    );
    const transport: TriggerChatTransport = new TriggerChatTransport({
      task: "my-chat-task",
      baseURL,
      accessToken: async () => valid,
      startSession,
      sessions: { [chatId]: { publicAccessToken: valid } },
    });

    expect(await transport.sendPendingMessage(chatId, userMessage("hi"))).toBe(true);
    expect(tap.appends().map((a) => a.status)).toEqual([404, 200]);

    await transport.start(uniqueChatId());

    expect(receivers).toHaveLength(2);
    expect(receivers.every((receiver) => receiver === transport)).toBe(true);
  });

  it("accessToken, when a real 401 on an append renews the token", async () => {
    // Catches: the transport's token renewal calling the app's `accessToken` as a bare
    // function, so a `function` callback sees `this` as undefined.
    const { env, tap, baseURL, chatId } = await setup();
    await createSession(env, chatId);
    const expired = await mintExpiredToken(env, chatId);
    const fresh = await mintToken(env, chatId);
    const receivers: unknown[] = [];
    const transport: TriggerChatTransport = new TriggerChatTransport({
      task: "my-chat-task",
      baseURL,
      accessToken: async function () {
        receivers.push(this);
        return fresh;
      },
      sessions: { [chatId]: { publicAccessToken: expired } },
    });

    expect(await transport.sendPendingMessage(chatId, userMessage("hi"))).toBe(true);

    expect(tap.appends().map((a) => a.status)).toEqual([401, 200]);
    expect(receivers).toHaveLength(1);
    expect(receivers[0]).toBe(transport);
  });

  it("fetch, on an append to `.in`", async () => {
    // Catches: the session ports calling the app's `fetch` override as a bare function, so a
    // `function` override sees `this` as undefined. Only `.in` is pinned: the `.out`
    // subscription's client (`sseFetchClient`) calls the override without a receiver too, as it
    // did before the session ports.
    const { env, baseURL, chatId } = await setup();
    await createSession(env, chatId);
    const valid = await mintToken(env, chatId);
    const receivers: unknown[] = [];
    const transport: TriggerChatTransport = new TriggerChatTransport({
      task: "my-chat-task",
      baseURL,
      accessToken: async () => valid,
      fetch: async function (url, init, ctx) {
        if (ctx.endpoint === "in") receivers.push(this);
        return fetch(url, init);
      },
      sessions: { [chatId]: { publicAccessToken: valid } },
    });

    expect(await transport.sendPendingMessage(chatId, userMessage("hi"))).toBe(true);

    expect(receivers.length).toBeGreaterThan(0);
    expect(receivers.every((receiver) => receiver === transport)).toBe(true);
  });
});
