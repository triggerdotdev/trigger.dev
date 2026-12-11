/**
 * Full-stack session-stream e2e.
 *
 * Boots the real webapp + Postgres + Redis + s2-lite 0.40.0 (via
 * startSessionStreamTestServer), then drives the session `.out` wire protocol
 * directly: a producer appends records straight to S2 (the agent simulator),
 * and the client subscribes through the webapp SSE proxy using the real
 * `SSEStreamSubscription` from `@trigger.dev/core` — the same code the browser
 * runs, minus the DOM.
 *
 * Requires a pre-built webapp: pnpm run build --filter webapp
 */
import { randomBytes } from "crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  apiClientManager,
  decodeSessionRecordOutput,
  SESSION_RECORD_OUTPUT_TYPE,
  SessionStreamInstance,
} from "@trigger.dev/core/v3";
import {
  runInMockTaskContext,
  StandardSessionStreamManager,
  type MockTaskContextOptions,
} from "@trigger.dev/core/v3/test";
import { sessions } from "@trigger.dev/sdk";
import { parseWaitpointId, WaitpointId } from "@trigger.dev/core/v3/isomorphic";
import { type LocalRedisCluster, startLocalRedisCluster } from "@internal/testcontainers";
import type { SessionStreamTestServer } from "@internal/testcontainers/webapp";
import { startSessionStreamTestServer } from "@internal/testcontainers/webapp";
import { createWaitpointStoreConnection } from "~/v3/utils/waitpointStoreConnection.server";
import { seedTestEnvironment } from "./helpers/seedTestEnvironment";
import { seedTestSession, seedTestUser } from "./helpers/seedTestSession";
import {
  appendInput,
  collectSessionOut,
  isTurnComplete,
  mintSessionToken,
  openChannelRaw,
  SessionStreamProducer,
  sessionStreamName,
} from "./helpers/sessionStream";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });

let server: SessionStreamTestServer;
// The waitpoint store, a Redis Cluster as in production. Configuring it routes nothing by itself:
// only an organization with the `waitpointStoreEnabled` flag mints its waitpoints there.
let waitpointStore: LocalRedisCluster | undefined;
/** The test's own connection to the waitpoint store, built as the webapp builds its own. */
let waitpointStoreConnection: ReturnType<typeof createWaitpointStoreConnection> | undefined;

beforeAll(async () => {
  waitpointStore = await startLocalRedisCluster();
  const waitpointStoreUrl = `redis://127.0.0.1:${waitpointStore.nodes[0]!.port}`;
  waitpointStoreConnection = createWaitpointStoreConnection(waitpointStoreUrl);
  server = await startSessionStreamTestServer({
    extraEnv: { RUN_ENGINE_WAITPOINT_STORE_REDIS_URL: waitpointStoreUrl },
  });
}, 180_000);

afterAll(async () => {
  await waitpointStoreConnection?.close();
  await server?.stop();
  await waitpointStore?.stop();
}, 120_000);

async function setupSession() {
  const { organization, project, environment, apiKey } = await seedTestEnvironment(server.prisma);
  const addressingKey = `sess-${randomBytes(6).toString("hex")}`;
  await server.prisma.session.create({
    data: {
      friendlyId: `session_${randomBytes(8).toString("hex")}`,
      externalId: addressingKey,
      type: "chat.agent",
      projectId: project.id,
      runtimeEnvironmentId: environment.id,
      environmentType: environment.type,
      organizationId: organization.id,
      taskIdentifier: "chat-agent",
      triggerConfig: { basePayload: {} },
    },
  });
  const token = await mintSessionToken({ apiKey, envId: environment.id, addressingKey });
  const streamName = sessionStreamName({
    orgId: organization.id,
    envSlug: environment.slug,
    envId: environment.id,
    addressingKey,
  });
  const producer = new SessionStreamProducer({
    endpoint: server.s2.endpoint,
    basin: server.s2.basin,
    streamName,
  });
  return { addressingKey, token, apiKey, producer, streamName, baseUrl: server.webapp.baseUrl };
}

function readableFrom<T>(chunks: T[]): ReadableStream<T> {
  return new ReadableStream<T>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

describe("session stream e2e", () => {
  it("E1 basic: data records + turn-complete are delivered in order", async () => {
    const { addressingKey, token, producer, baseUrl } = await setupSession();

    await producer.appendData({ n: 0 }, "p0");
    await producer.appendData({ n: 1 }, "p1");
    await producer.appendData({ n: 2 }, "p2");
    await producer.appendTurnComplete();

    const { parts } = await collectSessionOut({
      baseUrl,
      addressingKey,
      token,
      until: (p) => p.some(isTurnComplete),
      maxMs: 20_000,
    });

    const dataChunks = parts
      .filter((p) => !isTurnComplete(p) && p.chunk != null)
      .map((p) => (p.chunk as { n: number }).n);

    expect(dataChunks).toEqual([0, 1, 2]);
    expect(parts.some(isTurnComplete)).toBe(true);

    const seqs = parts.map((p) => Number(p.id));
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
  });

  it("E2 continuation: seq is monotonic across two turns on the same .out", async () => {
    const { addressingKey, token, producer, baseUrl } = await setupSession();

    await producer.appendData({ n: 0 }, "p0");
    await producer.appendTurnComplete();
    await producer.appendData({ n: 1 }, "p1");
    await producer.appendData({ n: 2 }, "p2");
    const tc2 = await producer.appendTurnComplete();

    const { parts } = await collectSessionOut({
      baseUrl,
      addressingKey,
      token,
      until: (p) => p.filter(isTurnComplete).length >= 2,
      maxMs: 20_000,
    });

    expect(parts.filter(isTurnComplete)).toHaveLength(2);
    const seqs = parts.map((p) => Number(p.id));
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(Math.max(...seqs)).toBe(tc2);
    const dataChunks = parts
      .filter((p) => !isTurnComplete(p) && p.chunk != null)
      .map((p) => (p.chunk as { n: number }).n);
    expect(dataChunks).toEqual([0, 1, 2]);
  });

  it("E5 no-dup reconnect: resume via Last-Event-ID delivers each record once", async () => {
    const { addressingKey, token, producer, baseUrl } = await setupSession();

    await producer.appendData({ n: 0 }, "p0");
    await producer.appendData({ n: 1 }, "p1");
    const s2 = await producer.appendData({ n: 2 }, "p2");

    const first = await collectSessionOut({
      baseUrl,
      addressingKey,
      token,
      until: (p) => p.filter((x) => x.chunk != null).length >= 3,
      maxMs: 20_000,
    });
    const firstSeqs = first.parts.map((p) => Number(p.id));
    expect(firstSeqs).toContain(s2);

    await producer.appendData({ n: 3 }, "p3");
    await producer.appendData({ n: 4 }, "p4");

    const second = await collectSessionOut({
      baseUrl,
      addressingKey,
      token,
      lastEventId: String(s2),
      until: (p) => p.filter((x) => x.chunk != null).length >= 2,
      maxMs: 20_000,
    });
    const secondSeqs = second.parts.map((p) => Number(p.id));

    const all = [...firstSeqs, ...secondSeqs];
    expect(new Set(all).size).toBe(all.length);
    const allData = [...first.parts, ...second.parts]
      .filter((p) => p.chunk != null)
      .map((p) => (p.chunk as { n: number }).n)
      .sort((a, b) => a - b);
    expect(allData).toEqual([0, 1, 2, 3, 4]);
  });

  it("E7 trim-at-tail: trim command record is filtered from the stream", async () => {
    const { addressingKey, token, producer, baseUrl } = await setupSession();

    await producer.appendData({ n: 0 }, "p0");
    const keep = await producer.appendData({ n: 1 }, "p1");
    await producer.appendTurnComplete();
    await producer.trim(keep);

    const { parts } = await collectSessionOut({
      baseUrl,
      addressingKey,
      token,
      until: (p) => p.some(isTurnComplete),
      maxMs: 15_000,
    });

    const commandRecords = parts.filter((p) => (p.headers ?? []).some(([k]) => k === ""));
    expect(commandRecords).toHaveLength(0);
    expect(parts.filter((p) => p.chunk != null).length).toBeGreaterThanOrEqual(1);
  });

  it("E8 in/append 413 for an oversized body still carries CORS headers", async () => {
    const { addressingKey, token, baseUrl } = await setupSession();

    const oversized = "x".repeat(2 * 1024 * 1024);
    const { status, acao } = await appendInput({
      baseUrl,
      addressingKey,
      token,
      origin: "http://example.com",
      body: JSON.stringify({ kind: "message", payload: { big: oversized } }),
    });

    expect(status).toBe(413);
    expect(acao).not.toBeNull();
  });

  it("E9 server peek fast-closes at a turn-complete tail with X-Session-Settled", async () => {
    const { addressingKey, token, producer, baseUrl } = await setupSession();

    await producer.appendData({ n: 0 }, "p0");
    const tc = await producer.appendTurnComplete();

    let result: Awaited<ReturnType<typeof openChannelRaw>> | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      result = await openChannelRaw({
        baseUrl,
        addressingKey,
        token,
        lastEventId: String(tc),
        peekSettled: true,
        timeoutInSeconds: 30,
        maxMs: 8_000,
      });
      if (result.status === 200 && result.sessionSettled === "true") break;
      await new Promise((r) => setTimeout(r, 500));
    }

    expect(result!.status).toBe(200);
    expect(result!.sessionSettled).toBe("true");
    expect(result!.closedMs).toBeLessThan(8_000);
  });

  /**
   * E10 head-start handover: the resume cursor the S2 stream writer reports
   * from `wait()` must point AT the last record it wrote, not one past it.
   * `chat.ln`'s warm process drains step 1 to `session.out`, hands that
   * cursor to the agent's resume subscribe, and the read proxy resumes from
   * `cursor + 1`. S2's append `end` is exclusive (last seq + 1), so if the
   * writer reports `end` the agent's first post-handover record is skipped.
   */
  it("E10 head-start handover cursor does not skip the first post-handover record", async () => {
    const { addressingKey, token, producer, streamName, baseUrl } = await setupSession();

    const writer = new SessionStreamInstance<{ n: number }>({
      apiClient: undefined as never,
      baseUrl,
      sessionId: addressingKey,
      io: "out",
      source: readableFrom([{ n: 0 }, { n: 1 }]),
      initializeSession: async () => ({
        headers: {
          "x-s2-access-token": "ignored",
          "x-s2-basin": server.s2.basin,
          "x-s2-stream-name": streamName,
          "x-s2-endpoint": server.s2.endpoint,
        },
      }),
    });

    const { lastEventId } = await writer.wait();
    expect(lastEventId).toBeDefined();

    const agentSeq = await producer.appendData({ n: 2 }, "agent-0");

    const { parts } = await collectSessionOut({
      baseUrl,
      addressingKey,
      token,
      lastEventId,
      until: (p) => p.some((x) => x.chunk != null),
      maxMs: 15_000,
    });

    const dataChunks = parts
      .filter((p) => p.chunk != null)
      .map((p) => (p.chunk as { n: number }).n);

    expect(dataChunks).toEqual([2]);
    expect(parts.map((p) => Number(p.id))).toContain(agentSeq);
  });

  it("E11 in/append delivers the record on the .in channel", async () => {
    const { addressingKey, token, apiKey, baseUrl } = await setupSession();

    const payload = JSON.stringify({ kind: "message", text: "hello from client" });
    const appended = await appendInput({
      baseUrl,
      addressingKey,
      token,
      partId: "in-0",
      body: payload,
    });
    expect(appended.status).toBe(200);

    // `.in` is the agent's to read: a public session token can append to it but not
    // subscribe, so the read side of this round trip uses the secret key.
    const denied = await openChannelRaw({
      baseUrl,
      addressingKey,
      token,
      io: "in",
      maxMs: 5_000,
    });
    expect(denied.status).toBe(403);

    const { parts } = await collectSessionOut({
      baseUrl,
      addressingKey,
      token: apiKey,
      io: "in",
      until: (p) => p.some((x) => x.chunk != null),
      maxMs: 15_000,
    });

    const got = parts.find((p) => p.chunk != null);
    expect(got).toBeTruthy();
    expect(String(got?.chunk)).toContain("hello from client");
  });

  it("E12 subscribe with an invalid token is rejected", async () => {
    const { addressingKey, baseUrl } = await setupSession();

    const { status } = await openChannelRaw({
      baseUrl,
      addressingKey,
      token: "tr_pub_invalid_not_a_real_token",
      maxMs: 5_000,
    });

    expect([401, 403]).toContain(status);
  });
});

/** A session whose run waits on `.in`, created the way an app creates one. */
async function setupSessionRun(opts: { waitpointStore?: boolean } = {}) {
  const { organization, project, environment, apiKey } = await seedTestEnvironment(server.prisma);
  if (opts.waitpointStore) {
    await server.prisma.organization.update({
      where: { id: organization.id },
      data: { featureFlags: { waitpointStoreEnabled: true } },
    });
  }
  const externalId = `wait-${randomBytes(6).toString("hex")}`;
  const res = await postJson("/api/v1/sessions", apiKey, {
    type: "chat.agent",
    externalId,
    taskIdentifier: "chat-agent",
    triggerConfig: { basePayload: {} },
  });
  expect(res.ok, await res.clone().text()).toBe(true);
  const { runId } = (await res.json()) as { runId: string };

  const appendFromApi = async (body: string, partId: string) => {
    const appended = await appendInput({
      baseUrl: server.webapp.baseUrl,
      addressingKey: externalId,
      token: apiKey,
      partId,
      body,
    });
    expect(appended.status, JSON.stringify(appended.json)).toBe(200);
    return (appended.json as { seq?: number }).seq;
  };
  /** A send from the dashboard playground, signed in as a member of the environment's org. */
  const appendFromPlayground = async (body: string, partId: string) => {
    const user = await seedTestUser(server.prisma);
    const member = await server.prisma.orgMember.create({
      data: { organizationId: organization.id, userId: user.id, role: "ADMIN" },
    });
    // A development environment is visible only to the member it belongs to.
    await server.prisma.runtimeEnvironment.update({
      where: { id: environment.id },
      data: { orgMemberId: member.id },
    });
    const appended = await fetch(
      `${server.webapp.baseUrl}/resources/orgs/${organization.slug}/projects/${project.slug}` +
        `/env/${environment.slug}/playground/realtime/v1/sessions/${encodeURIComponent(externalId)}/in/append`,
      {
        method: "POST",
        headers: {
          Cookie: await seedTestSession({ userId: user.id }),
          "Content-Type": "application/json",
          "X-Part-Id": partId,
        },
        body,
      }
    );
    const json = (await appended.json()) as { seq?: number };
    expect(appended.status, JSON.stringify(json)).toBe(200);
    return json.seq;
  };
  const append = (body: string, partId: string, via: "api" | "playground" = "api") =>
    via === "api" ? appendFromApi(body, partId) : appendFromPlayground(body, partId);
  /** A `.in` record written straight to S2 with an empty part id. */
  const appendToS2WithoutPartId = (body: string) =>
    new SessionStreamProducer({
      endpoint: server.s2.endpoint,
      basin: server.s2.basin,
      streamName: sessionStreamName({
        orgId: organization.id,
        envSlug: environment.slug,
        envId: environment.id,
        addressingKey: externalId,
        io: "in",
      }),
    }).appendData(body, "");
  const wait = async (opts: {
    outputFormat?: "record";
    lastSeqNum?: number;
    idempotencyKey?: string;
  }) => {
    const waited = await postJson(`/api/v1/runs/${runId}/session-streams/wait`, apiKey, {
      session: externalId,
      io: "in",
      timeout: "1h",
      ...opts,
    });
    expect(waited.status, await waited.clone().text()).toBe(200);
    return ((await waited.json()) as { waitpointId: string }).waitpointId;
  };
  /** The `.in` records as stored, read back with the secret key. */
  const readIn = async () => {
    const read = await fetch(
      `${server.webapp.baseUrl}/realtime/v1/sessions/${encodeURIComponent(externalId)}/in/records`,
      { headers: { Authorization: `Bearer ${apiKey}` } }
    );
    expect(read.status).toBe(200);
    return ((await read.json()) as { records: Array<{ data: string; id: string; seqNum: number }> })
      .records;
  };
  /** The waitpoint as the API returns it, from Postgres or from the waitpoint store. */
  const waitpointOutput = async (friendlyId: string) => {
    const read = await fetch(`${server.webapp.baseUrl}/api/v1/waitpoints/tokens/${friendlyId}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    expect(read.status, await read.clone().text()).toBe(200);
    const { status, output, outputType } = (await read.json()) as {
      status: string;
      output?: string;
      outputType: string;
    };
    return { status, output, outputType };
  };
  return {
    runId,
    externalId,
    apiKey,
    append,
    appendToS2WithoutPartId,
    wait,
    readIn,
    waitpointOutput,
  };
}

async function postJson(path: string, apiKey: string, body: unknown) {
  return fetch(`${server.webapp.baseUrl}${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

// A chat message whose text holds quotes, a backslash and a newline, so any re-encoding shows.
const message = JSON.stringify({ kind: "message", text: 'say "hi"\nthen \\ wait' });

const isStoreWaitpoint = (friendlyId: string) =>
  parseWaitpointId(WaitpointId.toId(friendlyId)).format !== "legacy";

/**
 * The completion as stored, which the engine hands the run when it resumes it: the waitpoint's
 * Postgres row, or the waitpoint store's completion read through the webapp's own connection.
 */
async function storedOutput(friendlyId: string) {
  const id = WaitpointId.toId(friendlyId);
  if (!isStoreWaitpoint(friendlyId)) {
    const row = await server.prisma.waitpoint.findFirst({
      where: { id },
      select: { output: true, outputType: true },
    });
    expect(row, "no waitpoint row").toBeTruthy();
    return { output: row!.output ?? undefined, outputType: row!.outputType };
  }
  const completion = (await waitpointStoreConnection!.store.readCompletedRecords([id])).get(
    id
  )?.completion;
  expect(completion?.output, "no inline completion in the waitpoint store").toHaveProperty(
    "inline"
  );
  const output = completion!.output as { inline: string };
  return { output: output.inline, outputType: completion!.outputType };
}

/**
 * The run resumes with the record when the waiter opted in (`record`), with the raw body otherwise
 * (`undefined`). Users read the raw body either way: the public API shows the waitpoint exactly as
 * it shows one completed for a waiter without the opt-in.
 */
async function expectCompletion(
  session: Awaited<ReturnType<typeof setupSessionRun>>,
  waitpointId: string,
  stored: { data: string; id: string; seqNum: number },
  resumesWith: "record" | undefined
) {
  expect(await session.waitpointOutput(waitpointId)).toEqual({
    status: "COMPLETED",
    output: stored.data,
    outputType: "application/json",
  });

  const resumed = await storedOutput(waitpointId);
  if (resumesWith === "record") {
    expect(resumed.outputType).toBe(SESSION_RECORD_OUTPUT_TYPE);
    expect(decodeSessionRecordOutput(resumed.output, resumed.outputType)).toEqual({
      seqNum: stored.seqNum,
      id: stored.id,
      body: stored.data,
    });
  } else {
    expect(resumed).toEqual({ output: stored.data, outputType: "application/json" });
  }
}

describe("session .in waiter output", () => {
  // Catches: the wait route's immediate completion (a record already after `lastSeqNum`) handing
  // an opted-in waiter the raw body, or a seq or id other than the stored record's, whether the
  // waitpoint lives in Postgres or in the waitpoint store (where the record type has to survive
  // the store's packet path); or changing the raw output a waiter without the opt-in reads.
  it.each([
    ["an opted-in waiter gets the record", "record" as const, false],
    ["a waiter without the opt-in gets the raw body", undefined, false],
    ["store on, an opted-in waiter gets the record", "record" as const, true],
    ["store on, a waiter without the opt-in gets the raw body", undefined, true],
  ])(
    "W1 a wait registered after the send completes at once: %s",
    async (_case, outputFormat, waitpointStore) => {
      const session = await setupSessionRun({ waitpointStore });
      await session.append(message, "first-message");

      const waitpointId = await session.wait({ outputFormat });

      expect(isStoreWaitpoint(waitpointId)).toBe(waitpointStore);
      const [stored] = await session.readIn();
      await expectCompletion(session, waitpointId, stored!, outputFormat);
    }
  );

  // Catches: a send through the public append route or the dashboard playground waking an
  // opted-in waiter without the seq the route returned and the part id it appended under, or
  // changing a raw waiter's output.
  it.each([
    ["an opted-in waiter gets the record", "record" as const, "api" as const],
    ["a waiter without the opt-in gets the raw body", undefined, "api" as const],
    ["playground, an opted-in waiter gets the record", "record" as const, "playground" as const],
    ["playground, a waiter without the opt-in gets the raw body", undefined, "playground" as const],
  ])("W2 a send wakes a waiting run: %s", async (_case, outputFormat, via) => {
    const session = await setupSessionRun();
    const waitpointId = await session.wait({ outputFormat });
    expect((await session.waitpointOutput(waitpointId)).status).toBe("WAITING");

    const seq = await session.append(message, "woke-it", via);

    const [stored] = await session.readIn();
    expect(stored).toMatchObject({ seqNum: seq, id: "woke-it" });
    await expectCompletion(session, waitpointId, stored!, outputFormat);
  });

  // Catches: a retried send whose part id was already appended (so it appends nothing and has no
  // seq) handing an opted-in waiter a record output with a made-up or stale seq.
  it("W3 a retried send that appends nothing wakes an opted-in waiter raw", async () => {
    const session = await setupSessionRun();
    const firstSeq = await session.append(message, "retried");
    const waitpointId = await session.wait({ outputFormat: "record", lastSeqNum: firstSeq });
    expect((await session.waitpointOutput(waitpointId)).status).toBe("WAITING");

    expect(await session.append(message, "retried")).toBeUndefined();

    const stored = await session.readIn();
    expect(stored).toHaveLength(1);
    await expectCompletion(session, waitpointId, stored[0]!, undefined);
  });

  // Catches: the wait route's immediate completion handing an opted-in waiter a record output
  // with an empty id, which the contract never emits, for a record stored without a part id.
  // The webapp's own appends always store one (Express drops an empty `X-Part-Id`, and a missing
  // one gets a generated id), so the record goes straight to S2, as a writer outside it can.
  it("W4 a wait after a record without a part id completes an opted-in waiter raw", async () => {
    const session = await setupSessionRun();
    await session.appendToS2WithoutPartId(message);

    const waitpointId = await session.wait({ outputFormat: "record" });

    const [stored] = await session.readIn();
    expect(stored).toMatchObject({ id: "" });
    await expectCompletion(session, waitpointId, stored!, undefined);
  });

  // Catches: an opted-in wait and a raw wait that share an idempotency key (so one waitpoint)
  // resuming the raw caller with the record format, because the opt-in stuck to the shared id.
  it("W5 an opted-in wait then a raw wait on one idempotency key wake it raw", async () => {
    const session = await setupSessionRun();
    const waitpointId = await session.wait({ outputFormat: "record", idempotencyKey: "shared" });
    expect(await session.wait({ idempotencyKey: "shared" })).toBe(waitpointId);

    await session.append(message, "woke-it");

    const [stored] = await session.readIn();
    await expectCompletion(session, waitpointId, stored!, undefined);
  });
});

describe("a resumed session.in.wait() against the real wait route", () => {
  const chat = (text: string) => ({ kind: "message", text: `${text}: "quoted"\nand \\ more` });

  // Catches: the SDK not taking the record a real wake hands over (a header or body its decoder
  // refuses, or a seq that is not the one after its cursor), or the hand-over repeating or
  // skipping the record after it. The messages alone pass if the SDK re-reads `.in` from the
  // wait's cursor instead, so the tail's reconnect cursor pins that it took the hand-over.
  it("W6 returns the message that woke the run, then the next one once, in order", async () => {
    const session = await setupSessionRun();
    const readFirstSeq = await session.append(JSON.stringify(chat("read first")), "read-first");
    const completions: Array<Awaited<ReturnType<typeof storedOutput>>> = [];
    // The `Last-Event-ID` each tail subscribe resumes after, in order.
    const tailCursors: Array<string | undefined> = [];
    let subscribesBeforeWake = 0;

    // The supervisor's half of a resume: the run continues with the completed waitpoint's
    // output as stored. The send that wakes it, and one after it, land while it is suspended.
    const runtimeManager: NonNullable<MockTaskContextOptions["runtimeManager"]> = {
      disable() {},
      async waitForWaitpoint({ waitpointFriendlyId }) {
        subscribesBeforeWake = tailCursors.length;
        await session.append(JSON.stringify(chat("woke the run")), "woke");
        // The append completes the waiters it drains before it responds.
        expect((await session.waitpointOutput(waitpointFriendlyId)).status).toBe("COMPLETED");
        const completed = await storedOutput(waitpointFriendlyId);
        completions.push(completed);
        await session.append(JSON.stringify(chat("sent after the wake")), "after");
        return {
          ok: true,
          output: completed.output,
          outputType: completed.outputType ?? undefined,
        };
      },
      waitForTask: () => Promise.reject(new Error("not used")),
      waitForBatch: () => Promise.reject(new Error("not used")),
    };

    const result = await apiClientManager.runWithConfig(
      { baseURL: server.webapp.baseUrl, accessToken: session.apiKey },
      async () => {
        const client = apiClientManager.clientOrThrow();
        const subscribe = client.subscribeToSessionStream.bind(client);
        client.subscribeToSessionStream = (...args: Parameters<typeof subscribe>) => {
          tailCursors.push(args[2]?.lastEventId);
          return subscribe(...args);
        };
        const manager = new StandardSessionStreamManager(client, server.webapp.baseUrl);
        try {
          return await runInMockTaskContext(
            async () => {
              const input = sessions.open(session.externalId).in;
              const before = await input.once({ timeoutMs: 10_000 });
              const woke = await input.wait();
              const next = await input.once({ timeoutMs: 10_000 });
              return { before, woke, next, left: input.peek() };
            },
            { ctx: { run: { id: session.runId } }, sessionStreamManager: manager, runtimeManager }
          );
        } finally {
          manager.disconnectStream(session.externalId, "in");
        }
      }
    );

    expect(result).toEqual({
      before: { ok: true, output: chat("read first") },
      woke: { ok: true, output: chat("woke the run") },
      next: { ok: true, output: chat("sent after the wake") },
      left: undefined,
    });
    // The wake handed over exactly the record after the wait's cursor, so the SDK took it.
    expect(completions).toHaveLength(1);
    expect(
      decodeSessionRecordOutput(completions[0]!.output, completions[0]!.outputType ?? undefined)
    ).toMatchObject({ seqNum: readFirstSeq! + 1, id: "woke" });
    // The tail came back after the handed-over record, not from the wait's cursor before it.
    expect(subscribesBeforeWake).toBeGreaterThan(0);
    expect(tailCursors[subscribesBeforeWake]).toBe(String(readFirstSeq! + 1));
  });
});
