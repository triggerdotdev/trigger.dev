import { randomBytes } from "crypto";
import { expect, vi } from "vitest";
import { apiClientManager } from "@trigger.dev/core/v3";
import type { SessionStreamTestServer } from "@internal/testcontainers/webapp";
import { seedTestEnvironment } from "./seedTestEnvironment";
import { mintSessionToken, SessionStreamProducer, sessionStreamName } from "./sessionStream";

/**
 * Shared setup for the e2e files that drive the SDK's chat clients
 * (`TriggerChatTransport`, `AgentChat`) against the real webapp, real S2 and
 * real tokens.
 */
export type ChatEnv = {
  server: SessionStreamTestServer;
  baseUrl: string;
  /** The environment's secret key: what an `AgentChat` or an agent run authenticates with. */
  apiKey: string;
  organizationId: string;
  envId: string;
  envSlug: string;
};

export async function seedChatEnv(
  server: SessionStreamTestServer,
  options: { type?: "DEVELOPMENT" | "PRODUCTION" } = {}
): Promise<ChatEnv> {
  const { organization, project, environment, apiKey } = await seedTestEnvironment(
    server.prisma,
    options
  );
  if (options.type === "PRODUCTION") {
    // A production environment needs a worker group to queue a run on.
    const token = await server.prisma.workerGroupToken.create({
      data: { tokenHash: `hash-${randomBytes(12).toString("hex")}` },
    });
    const group = await server.prisma.workerInstanceGroup.create({
      data: {
        type: "MANAGED",
        name: `group-${token.id}`,
        masterQueue: `master-${token.id}`,
        tokenId: token.id,
      },
    });
    await server.prisma.project.update({
      where: { id: project.id },
      data: { defaultWorkerGroupId: group.id },
    });
  }
  return {
    server,
    baseUrl: server.webapp.baseUrl,
    apiKey,
    organizationId: organization.id,
    envId: environment.id,
    envSlug: environment.slug,
  };
}

export const uniqueChatId = (prefix = "chat") => `${prefix}-${randomBytes(6).toString("hex")}`;

/** Runs `fn` with the SDK's global API client pointed at `baseURL`, as a server-side caller would. */
export async function withApiClient<T>(
  env: Pick<ChatEnv, "apiKey">,
  baseURL: string,
  fn: () => Promise<T>,
  options?: { refreshAccessToken?: () => Promise<string> }
): Promise<T> {
  return await apiClientManager.runWithConfig(
    { baseURL, secretKey: env.apiKey, refreshAccessToken: options?.refreshAccessToken },
    fn
  );
}

/** A session-scoped public token for `chatId`, signed with the environment's key. */
export function mintToken(
  env: Pick<ChatEnv, "apiKey" | "envId">,
  chatId: string,
  expirationTime?: number | string
) {
  return mintSessionToken({
    apiKey: env.apiKey,
    envId: env.envId,
    addressingKey: chatId,
    expirationTime,
  });
}

/** Signed correctly and for the right session, but already past its expiry. */
export function mintExpiredToken(env: Pick<ChatEnv, "apiKey" | "envId">, chatId: string) {
  return mintToken(env, chatId, Math.floor(Date.now() / 1000) - 60);
}

/**
 * Rotates the environment's key in Postgres, so a token signed with the old one
 * stops verifying, and polls until the webapp itself answers `staleToken` with a
 * 401. Returns the environment under its new key and a token for `chatId` signed
 * with it.
 */
export async function rotateEnvironmentKey(env: ChatEnv, chatId: string, staleToken: string) {
  const apiKey = `tr_dev_rotated${Date.now().toString(16)}${chatId.slice(-6)}`;
  await env.server.prisma.runtimeEnvironment.update({
    where: { id: env.envId },
    data: { apiKey },
  });
  const renewed = await mintToken({ apiKey, envId: env.envId }, chatId);
  await vi.waitFor(
    async () => {
      const res = await fetch(
        `${env.baseUrl}/realtime/v1/sessions/${encodeURIComponent(chatId)}/out/records`,
        { headers: { Authorization: `Bearer ${staleToken}` } }
      );
      expect(res.status).toBe(401);
    },
    { timeout: 15_000, interval: 100 }
  );
  return { env: { ...env, apiKey }, renewed };
}

/** Creates the session through the public API (which also triggers its first run). */
export async function createSession(env: ChatEnv, chatId: string, taskIdentifier = "chat-agent") {
  const res = await fetch(`${env.baseUrl}/api/v1/sessions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      type: "chat.agent",
      externalId: chatId,
      taskIdentifier,
      triggerConfig: { basePayload: {} },
    }),
  });
  if (!res.ok) throw new Error(`creating session ${chatId} failed: ${res.status}`);
  return (await res.json()) as { publicAccessToken: string; pendingVersion?: boolean };
}

export type InRecord = { id: string; seqNum: number; body: any };

/** Every record on the session's `.in`, through the API a customer reads with. */
export async function readIn(env: ChatEnv, chatId: string): Promise<InRecord[]> {
  const res = await fetch(
    `${env.baseUrl}/realtime/v1/sessions/${encodeURIComponent(chatId)}/in/records`,
    { headers: { Authorization: `Bearer ${env.apiKey}` } }
  );
  if (!res.ok) throw new Error(`reading .in of ${chatId} failed: ${res.status}`);
  const { records } = (await res.json()) as {
    records: Array<{ id: string; seqNum: number; data: string }>;
  };
  return records.map((r) => ({ id: r.id, seqNum: r.seqNum, body: JSON.parse(r.data) }));
}

/** The writer an agent run uses for `.out`. */
export function outProducer(env: ChatEnv, chatId: string) {
  return new SessionStreamProducer({
    endpoint: env.server.s2.endpoint,
    basin: env.server.s2.basin,
    streamName: sessionStreamName({
      orgId: env.organizationId,
      envSlug: env.envSlug,
      envId: env.envId,
      addressingKey: chatId,
    }),
  });
}

/**
 * Writes one answered turn to `.out`: a text part, then the turn boundary.
 * Returns the seq of each record.
 */
export async function writeReply(
  producer: SessionStreamProducer,
  text: string,
  id = randomBytes(4).toString("hex"),
  /** The boundary's `.in` cursor: the seq of the message this turn answered. */
  inCursor?: number
) {
  const start = await producer.appendData({ type: "text-start", id }, `${id}-s`);
  const delta = await producer.appendData({ type: "text-delta", id, delta: text }, `${id}-d`);
  const end = await producer.appendData({ type: "text-end", id }, `${id}-e`);
  const boundary = await producer.appendTurnComplete(undefined, inCursor);
  return { start, delta, end, boundary };
}
