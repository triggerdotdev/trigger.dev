// The run inspector's Agent tab reads a session's `.out` with the dashboard cookie. Drives the real
// route loader with no module mocks: a real Postgres (membership, project, environment, run and
// session lookups), a real dashboard session cookie, a real Redis and a real S2 (s2-lite). A
// turn-complete record that carries the turn refresh header is delivered without it, while the
// rest of the record still arrives.

import { createStandalonePostgresContainer } from "@internal/testcontainers";
import { createS2Container, type StartedS2Container } from "@internal/testcontainers/webapp";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createRedisContainer } from "../../../internal-packages/testcontainers/src/utils";
import { pointAllRedisAt } from "./helpers/redisEnv";
import { seedTestEnvironment } from "./helpers/seedTestEnvironment";
import { seedTestRun } from "./helpers/seedTestRun";
import { seedTestUser } from "./helpers/seedTestSession";
import { SessionStreamProducer, sessionStreamName } from "./helpers/sessionStream";

import type * as Route from "~/routes/resources.orgs.$organizationSlug.projects.$projectParam.env.$envParam.runs.$runParam.realtime.v1.sessions.$sessionId.$io";
import type * as Database from "~/db.server";
import type * as SessionStorage from "~/services/sessionStorage.server";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 180_000 });

const TOKEN_HEADER = "public-access-token";
const DUMMY_TOKEN = "dummy-turn-credential-value";

let postgres: Awaited<ReturnType<typeof createStandalonePostgresContainer>>;
let redis: Awaited<ReturnType<typeof createRedisContainer>>;
let s2: StartedS2Container;
let loader: typeof Route.loader;
let database: typeof Database;
let sessionStorage: typeof SessionStorage;

beforeAll(async () => {
  postgres = await createStandalonePostgresContainer();
  redis = await createRedisContainer({});
  s2 = await createS2Container();

  pointAllRedisAt(redis.container.getHost(), redis.container.getPort());
  vi.stubEnv("DATABASE_URL", postgres.url);
  vi.stubEnv("CONTROL_PLANE_DATABASE_URL", postgres.url);
  vi.stubEnv("DATABASE_READ_REPLICA_URL", postgres.url);
  vi.stubEnv("CONTROL_PLANE_DATABASE_READ_REPLICA_URL", postgres.url);
  vi.stubEnv("RBAC_FORCE_FALLBACK", "1");
  vi.stubEnv("ENCRYPTION_KEY", "test-encryption-key-for-e2e!!!!!");
  vi.stubEnv("REALTIME_STREAMS_S2_BASIN", s2.basin);
  vi.stubEnv("REALTIME_STREAMS_S2_ENDPOINT", `${s2.endpoint}/v1`);
  vi.stubEnv("REALTIME_STREAMS_S2_SKIP_ACCESS_TOKENS", "true");
  vi.stubEnv("REALTIME_STREAMS_S2_LOG_LEVEL", "error");

  database = await import("~/db.server");
  sessionStorage = await import("~/services/sessionStorage.server");
  ({ loader } =
    await import("~/routes/resources.orgs.$organizationSlug.projects.$projectParam.env.$envParam.runs.$runParam.realtime.v1.sessions.$sessionId.$io"));
}, 240_000);

afterAll(async () => {
  await database?.$replica.$disconnect();
  await database?.prisma.$disconnect();
  await postgres?.container.stop();
  await redis?.container.stop();
  await s2?.container.stop();
  vi.unstubAllEnvs();
});

async function seed({ isMember }: { isMember: boolean }) {
  const { prisma } = database;
  const { organization, project, environment } = await seedTestEnvironment(prisma);
  await prisma.runtimeEnvironment.update({
    where: { id: environment.id },
    data: { type: "PRODUCTION", slug: "prod" },
  });
  const user = await seedTestUser(prisma);
  if (isMember) {
    await prisma.orgMember.create({
      data: { userId: user.id, organizationId: organization.id, role: "MEMBER" },
    });
  }

  const chatId = `chat_${user.id}`;
  const friendlyId = `session_${user.id}`;
  const session = await prisma.session.create({
    data: {
      friendlyId,
      externalId: chatId,
      type: "chat.agent",
      projectId: project.id,
      runtimeEnvironmentId: environment.id,
      environmentType: "PRODUCTION",
      organizationId: organization.id,
      taskIdentifier: "agent-task",
      triggerConfig: { basePayload: {} },
    },
  });
  const { run, runFriendlyId } = await seedTestRun(prisma, {
    environmentId: environment.id,
    projectId: project.id,
  });
  await prisma.sessionRun.create({
    data: { sessionId: session.id, runId: run.id, reason: "initial" },
  });

  const producer = new SessionStreamProducer({
    endpoint: s2.endpoint,
    basin: s2.basin,
    streamName: sessionStreamName({
      orgId: organization.id,
      envSlug: "prod",
      envId: environment.id,
      addressingKey: chatId,
    }),
  });
  await producer.appendData({ type: "text-delta", delta: "hi" }, "p0");
  await producer.appendTurnComplete(DUMMY_TOKEN);

  const cookieSession = await sessionStorage.getSession();
  cookieSession.set("user", { userId: user.id });
  const cookie = (await sessionStorage.commitSession(cookieSession)).split(";")[0]!;

  return { organization, project, chatId, friendlyId, runFriendlyId, cookie };
}

async function openAgentTab(s: Awaited<ReturnType<typeof seed>>, sessionId: string) {
  return loader({
    request: new Request("https://app.example.com/inspector", {
      headers: { Cookie: s.cookie, "Timeout-Seconds": "1" },
    }),
    params: {
      organizationSlug: s.organization.slug,
      projectParam: s.project.slug,
      envParam: "prod",
      runParam: s.runFriendlyId,
      sessionId,
      io: "out",
    },
    context: {},
  }) as Promise<Response>;
}

describe("run inspector Agent tab .out loader", () => {
  // Catches: the Agent tab's `.out` stream carrying the turn refresh header, whichever id the tab
  // addresses the session by.
  it("streams the turn-complete without the refresh header, by chat id and by friendly id", async () => {
    const s = await seed({ isMember: true });

    for (const sessionId of [s.chatId, s.friendlyId]) {
      const res = await openAgentTab(s, sessionId);
      const text = await res.text();

      expect(res.status, sessionId).toBe(200);
      expect(text, sessionId).toContain("text-delta");
      expect(text, sessionId).toContain('"turn-complete"');
      expect(text, sessionId).not.toContain(TOKEN_HEADER);
      expect(text, sessionId).not.toContain(DUMMY_TOKEN);
    }
  });

  // Catches: the membership lookup being skipped, which would let any signed-in user read the tab.
  it("does not stream anything to a signed-in user who is not an org member", async () => {
    const s = await seed({ isMember: false });

    const res = await openAgentTab(s, s.chatId);

    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain("turn-complete");
  });
});
