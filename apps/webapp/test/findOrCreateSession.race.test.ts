import { describe, expect, vi } from "vitest";

// sessions.server imports `~/db.server` at load; the service under test gets the test
// container's client through its `db` parameter instead.
vi.mock("~/db.server", () => ({
  prisma: {},
  $replica: {},
}));

import { postgresTest } from "@internal/testcontainers";
import { SessionId } from "@trigger.dev/core/v3/isomorphic";
import type { AuthenticatedEnvironment } from "~/services/apiAuth.server";
import { findOrCreateSession } from "~/services/realtime/sessions.server";
import { seedTestEnvironment } from "./helpers/seedTestEnvironment";
import { raceAgainstUncommittedInsert } from "./helpers/uncommittedInsertRace";

vi.setConfig({ testTimeout: 60_000 });

const winnerConfig = { basePayload: { from: "winner" } };
const contenderConfig = { basePayload: { from: "contender" } };

// Catches: the request that loses a create race on (environment, externalId) throwing a unique
// constraint error (a 500 on POST /api/v1/sessions) instead of returning the winner's session.
// Every caller passes `refreshTriggerConfig: false`, so this is the path they all race on.
describe("findOrCreateSession when another request creates the same externalId first", () => {
  postgresTest(
    "returns the winner's session to the create route, as a cached session",
    async ({ prisma }) => {
      const seeded = await seedTestEnvironment(prisma);
      const environment = (await prisma.runtimeEnvironment.findFirstOrThrow({
        where: { id: seeded.environment.id },
        include: { organization: true, project: true },
      })) as unknown as AuthenticatedEnvironment;
      const externalId = "chat-raced";
      const winnerIds = SessionId.generate();

      const { winner, contender } = await raceAgainstUncommittedInsert(
        prisma,
        (tx) =>
          tx.session.create({
            data: {
              id: winnerIds.id,
              friendlyId: winnerIds.friendlyId,
              externalId,
              type: "chat.agent",
              taskIdentifier: "chat",
              triggerConfig: winnerConfig,
              projectId: environment.projectId,
              runtimeEnvironmentId: environment.id,
              environmentType: environment.type,
              organizationId: environment.organizationId,
            },
          }),
        () =>
          findOrCreateSession({
            environment,
            externalId,
            type: "chat.agent",
            taskIdentifier: "chat",
            triggerConfig: contenderConfig,
            refreshTriggerConfig: false,
            db: prisma,
          })
      );

      if (contender.status === "rejected") throw contender.reason;
      expect(contender.value.isCached).toBe(true);
      expect(contender.value.session).toMatchObject({
        id: winner.id,
        friendlyId: winner.friendlyId,
        triggerConfig: winnerConfig,
      });
      await expect(
        prisma.session.count({ where: { runtimeEnvironmentId: environment.id, externalId } })
      ).resolves.toBe(1);
    }
  );
});
