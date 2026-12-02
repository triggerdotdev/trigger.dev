/**
 * Session `.out` reads over real HTTP against the built webapp + Postgres + Redis + s2-lite: the
 * turn refresh header an agent writes on a turn-complete record is never returned. Every kind of
 * reader (the dashboard's `.out` token, a watch token, the chat's own token, an `.in` writer and
 * the secret key) gets the record without it, from both the JSON and the SSE read, including for
 * records written earlier and after the session closes.
 *
 * Requires a pre-built webapp: pnpm run build --filter webapp
 */
import { randomBytes } from "crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { SessionStreamTestServer } from "@internal/testcontainers/webapp";
import { startSessionStreamTestServer } from "@internal/testcontainers/webapp";
import { seedTestEnvironment } from "./helpers/seedTestEnvironment";
import {
  mintSessionToken,
  SessionStreamProducer,
  sessionStreamName,
} from "./helpers/sessionStream";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });

let server: SessionStreamTestServer;

beforeAll(async () => {
  server = await startSessionStreamTestServer();
}, 180_000);

afterAll(async () => {
  await server?.stop();
}, 120_000);

const RUN_ID = "run_turnrefresh";
const TOKEN_HEADER = "public-access-token";

async function mintViaServer(apiKey: string, scopes: string[]) {
  const res = await fetch(`${server.webapp.baseUrl}/api/v1/auth/public-tokens`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ scopes, expirationTime: "1h" }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

async function seedChat() {
  const { organization, project, environment, apiKey } = await seedTestEnvironment(server.prisma);
  const chatId = `chat_${randomBytes(6).toString("hex")}`;
  const friendlyId = `session_${randomBytes(8).toString("hex")}`;
  await server.prisma.session.create({
    data: {
      friendlyId,
      externalId: chatId,
      type: "chat.agent",
      projectId: project.id,
      runtimeEnvironmentId: environment.id,
      environmentType: environment.type,
      organizationId: organization.id,
      taskIdentifier: "my-agent",
      triggerConfig: { basePayload: { chatId } },
    },
  });
  const producer = new SessionStreamProducer({
    endpoint: server.s2.endpoint,
    basin: server.s2.basin,
    streamName: sessionStreamName({
      orgId: organization.id,
      envSlug: environment.slug,
      envId: environment.id,
      addressingKey: chatId,
    }),
  });
  const turnScopes = [
    `read:runs:${RUN_ID}`,
    `read:sessions:${chatId}`,
    `write:inputStreams:${RUN_ID}`,
    `write:sessions:${chatId}`,
  ];
  return { environment, apiKey, chatId, friendlyId, producer, turnScopes };
}

type Tokens = Record<"outOnly" | "watch" | "owner" | "inWriter" | "secretKey", string>;

async function tokensFor(apiKey: string, envId: string, chatId: string): Promise<Tokens> {
  return {
    // What the dashboard hands its browser.
    outOnly: await mintViaServer(apiKey, [`read:sessions:${chatId}:out`]),
    // What `chat.createWatchToken` mints.
    watch: await mintViaServer(apiKey, [`read:sessions:${chatId}`]),
    // What the session start flow hands the chat's owner.
    owner: await mintSessionToken({ apiKey, envId, addressingKey: chatId }),
    inWriter: await mintViaServer(apiKey, [
      `read:sessions:${chatId}:out`,
      `write:sessions:${chatId}:in`,
    ]),
    secretKey: apiKey,
  };
}

async function readJson(chatId: string, token: string) {
  const res = await fetch(`${server.webapp.baseUrl}/realtime/v1/sessions/${chatId}/out/records`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const body = (await res.json()) as {
    records?: Array<{ headers?: Array<[string, string]> }>;
  };
  const headers = (body.records ?? []).flatMap((r) => r.headers ?? []);
  return { status: res.status, headers, raw: JSON.stringify(body) };
}

async function readSse(chatId: string, token: string) {
  const res = await fetch(`${server.webapp.baseUrl}/realtime/v1/sessions/${chatId}/out`, {
    headers: { Authorization: `Bearer ${token}`, "Timeout-Seconds": "1" },
  });
  return { status: res.status, text: await res.text() };
}

const ALL_READERS = ["outOnly", "watch", "owner", "inWriter", "secretKey"] as const;

describe("turn refresh header on session .out reads", () => {
  // Catches: the turn refresh header coming back to any kind of reader, the chat's own token and
  // the secret key included.
  it("gives every kind of reader the turn-complete without the header, from JSON and SSE", async () => {
    const { environment, apiKey, chatId, producer, turnScopes } = await seedChat();
    const tokens = await tokensFor(apiKey, environment.id, chatId);
    const turnToken = await mintViaServer(apiKey, turnScopes);
    await producer.appendData({ type: "text-delta", id: "t", delta: "hi" }, "p0");
    await producer.appendTurnComplete(turnToken);

    for (const kind of ALL_READERS) {
      const json = await readJson(chatId, tokens[kind]);
      expect(json.status, kind).toBe(200);
      expect(
        json.headers.map(([name]) => name),
        kind
      ).toContain("trigger-control");
      expect(
        json.headers.map(([name]) => name),
        kind
      ).not.toContain(TOKEN_HEADER);
      expect(json.raw, kind).not.toContain(turnToken);

      const sse = await readSse(chatId, tokens[kind]);
      expect(sse.status, kind).toBe(200);
      expect(sse.text, kind).toContain('"turn-complete"');
      expect(sse.text, kind).not.toContain(TOKEN_HEADER);
      expect(sse.text, kind).not.toContain(turnToken);
    }
  });

  // Catches: the token an older agent build wrote in the turn-complete record's body (no header)
  // coming back to any kind of reader, from JSON or SSE.
  it("gives every kind of reader the turn-complete without the token the oldest builds wrote in the body", async () => {
    const { environment, apiKey, chatId, producer, turnScopes } = await seedChat();
    const tokens = await tokensFor(apiKey, environment.id, chatId);
    const turnToken = await mintViaServer(apiKey, turnScopes);
    await producer.appendData({ type: "text-delta", id: "t", delta: "hi" }, "p0");
    await producer.appendData(
      { type: "trigger:turn-complete", publicAccessToken: turnToken },
      "p-body-turn"
    );

    for (const kind of ALL_READERS) {
      const json = await readJson(chatId, tokens[kind]);
      expect(json.status, kind).toBe(200);
      expect(json.raw, kind).not.toContain(turnToken);
      expect(json.raw, kind).toContain("trigger:turn-complete");
      expect(json.raw, kind).toContain("p-body-turn");

      const sse = await readSse(chatId, tokens[kind]);
      expect(sse.status, kind).toBe(200);
      expect(sse.text, kind).not.toContain(turnToken);
      expect(sse.text, kind).not.toContain("publicAccessToken");
      expect(sse.text, kind).toContain("trigger:turn-complete");
      expect(sse.text, kind).toContain("p-body-turn");
    }
  });

  // Catches: records written before the filter existed, or kept past the SDK's trim or the
  // session's close, still carrying the header.
  it("gives every reader no header after several turns with trims, and after the session closes", async () => {
    const { environment, apiKey, chatId, producer, turnScopes } = await seedChat();
    const tokens = await tokensFor(apiKey, environment.id, chatId);
    const t1 = await mintViaServer(apiKey, turnScopes);
    await new Promise((r) => setTimeout(r, 1100));
    const t2 = await mintViaServer(apiKey, turnScopes);
    await new Promise((r) => setTimeout(r, 1100));
    const t3 = await mintViaServer(apiKey, turnScopes);

    await producer.appendData({ type: "text-delta", id: "t", delta: "1" }, "p1");
    const s1 = await producer.appendTurnComplete(t1);
    await producer.appendData({ type: "text-delta", id: "t", delta: "2" }, "p2");
    const s2 = await producer.appendTurnComplete(t2);
    await producer.trim(s1);
    await producer.appendData({ type: "text-delta", id: "t", delta: "3" }, "p3");
    await producer.appendTurnComplete(t3);
    await producer.trim(s2);

    const readAll = async () => {
      const out: string[] = [];
      for (const kind of ALL_READERS) {
        out.push(
          (await readJson(chatId, tokens[kind])).raw,
          (await readSse(chatId, tokens[kind])).text
        );
      }
      return out.join("\n");
    };

    const before = await readAll();
    for (const t of [t1, t2, t3]) expect(before).not.toContain(t);
    expect(before).toContain("turn-complete");

    const closed = await fetch(`${server.webapp.baseUrl}/api/v1/sessions/${chatId}/close`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "done" }),
    });
    expect(closed.status).toBe(200);

    const after = await readAll();
    for (const t of [t1, t2, t3]) expect(after).not.toContain(t);
    expect(after).toContain("turn-complete");
  });

  // Catches: the session's own token being treated differently depending on which id the token
  // and the read each use (the chat id or the session's friendly id).
  it("gives the chat's own token no header whichever id the token and the read use", async () => {
    const { environment, apiKey, chatId, friendlyId, producer, turnScopes } = await seedChat();
    const turnToken = await mintViaServer(apiKey, turnScopes);
    await producer.appendTurnComplete(turnToken);

    const byFriendlyId = await mintSessionToken({
      apiKey,
      envId: environment.id,
      addressingKey: friendlyId,
    });
    const byChatId = await mintSessionToken({
      apiKey,
      envId: environment.id,
      addressingKey: chatId,
    });
    const cases = [
      { token: byFriendlyId, readBy: chatId },
      { token: byChatId, readBy: friendlyId },
    ];

    for (const { token, readBy } of cases) {
      const json = await readJson(readBy, token);
      expect(json.status).toBe(200);
      expect(json.headers.map(([name]) => name)).toContain("trigger-control");
      expect(json.headers.map(([name]) => name)).not.toContain(TOKEN_HEADER);
      expect(json.raw).not.toContain(turnToken);
      const sse = await readSse(readBy, token);
      expect(sse.status).toBe(200);
      expect(sse.text).toContain('"turn-complete"');
      expect(sse.text).not.toContain(turnToken);
    }
  });

  // Catches: the redaction buffering a held-open stream, so a turn-complete appended after the
  // reader connected arrives late or never.
  it("delivers a turn-complete appended after an .out-only reader connected, without the header", async () => {
    const { environment, apiKey, chatId, producer, turnScopes } = await seedChat();
    const tokens = await tokensFor(apiKey, environment.id, chatId);
    const turnToken = await mintViaServer(apiKey, turnScopes);
    await producer.appendData({ type: "text-delta", id: "t", delta: "hi" }, "p0");

    const ac = new AbortController();
    const res = await fetch(`${server.webapp.baseUrl}/realtime/v1/sessions/${chatId}/out`, {
      headers: { Authorization: `Bearer ${tokens.outOnly}`, "Timeout-Seconds": "30" },
      signal: ac.signal,
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const deadline = Date.now() + 20_000;
    let appended = false;
    while (Date.now() < deadline && !text.includes("turn-complete")) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      if (!appended && text.includes('"records"')) {
        appended = true;
        await producer.appendTurnComplete(turnToken);
      }
    }
    ac.abort();

    expect(appended).toBe(true);
    expect(text).toContain("turn-complete");
    expect(text).not.toContain(TOKEN_HEADER);
    expect(text).not.toContain(turnToken);
  });
});
