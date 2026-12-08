// A findRuns by a friendly id set of generation 3 runs, through the routing store over real stores:
// the active run store under m on a local cluster, and the Postgres stores (legacy, new, shard a and
// an archive) each on its own database. Every Postgres statement is seen through a Prisma query
// extension that passes it on unchanged.
import { createRedisClusterClient, type Cluster } from "@internal/redis";
import type { RunOpsPrismaClient } from "@internal/run-ops-database";
import {
  hasLocalRedisServer,
  makeNShardRunOpsPostgresTest,
  startLocalRedisCluster,
  type LocalRedisCluster,
} from "@internal/testcontainers";
import { generateRunOpsIdV2 } from "@trigger.dev/core/v3/isomorphic";
import type { PrismaClient } from "@trigger.dev/database";
import { afterAll, beforeAll, describe, expect } from "vitest";
import { ActiveRunStore } from "./activeRunStore/activeRunStore.js";
import { ActiveRunStoreUnsupportedError } from "./activeRunStore/errors.js";
import { PostgresRunStore } from "./PostgresRunStore.js";
import { MEMORYDB_SHARD_KEY, RoutingRunStore, type MemoryDbGate } from "./runOpsStore.js";
import { buildActiveRunCreateInput, generation3RunId } from "./testFixtures/activeRunFixtures.js";

const storesTest = makeNShardRunOpsPostgresTest(2);

type Statements = Record<string, string[]>;

// The store on `prisma`, whose every statement is recorded under `name` and then sent as it was.
function observedStore(
  prisma: PrismaClient | RunOpsPrismaClient,
  variant: "legacy" | "dedicated",
  name: string,
  statements: Statements
) {
  statements[name] = [];
  const observed = (prisma as unknown as { $extends: (config: unknown) => unknown }).$extends({
    query: {
      $allOperations({
        model,
        operation,
        args,
        query,
      }: {
        model?: string;
        operation: string;
        args: unknown;
        query: (args: unknown) => Promise<unknown>;
      }) {
        statements[name]!.push(`${model ?? "$"}.${operation}`);
        return query(args);
      },
    },
  });
  return new PostgresRunStore({
    prisma: observed as never,
    readOnlyPrisma: observed as never,
    schemaVariant: variant,
  });
}

describe.skipIf(!hasLocalRedisServer())("findRuns by friendly ids of generation 3 runs", () => {
  let cluster: LocalRedisCluster;
  let client: Cluster;

  beforeAll(async () => {
    cluster = await startLocalRedisCluster();
    client = createRedisClusterClient({ nodes: cluster.nodes });
    const deadline = Date.now() + 30_000;
    for (;;) {
      try {
        await client.set("{probe}ready", "1");
        break;
      } catch (error) {
        if (Date.now() > deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  });

  afterAll(async () => {
    await client?.quit();
    await cluster?.stop();
  });

  function stores(
    prismas: {
      legacyPrisma: PrismaClient;
      newPrisma: RunOpsPrismaClient;
      shardPrismas: RunOpsPrismaClient[];
    },
    options: { archiveFlagsOn?: boolean } = {}
  ) {
    const statements: Statements = {};
    const memoryDb = new ActiveRunStore({ client });
    const archive =
      options.archiveFlagsOn === undefined
        ? undefined
        : observedStore(prismas.shardPrismas[1]!, "dedicated", "archive", statements);
    const gate: MemoryDbGate = {
      bornHere: () => false,
      organizationOpens: async () => false,
      archiveFlagsOn: async () => options.archiveFlagsOn === true,
    };
    const router = new RoutingRunStore({
      new: observedStore(prismas.newPrisma, "dedicated", "new", statements),
      legacy: observedStore(prismas.legacyPrisma, "legacy", "legacy", statements),
      shards: [
        { key: "a", store: observedStore(prismas.shardPrismas[0]!, "dedicated", "a", statements) },
        { key: MEMORYDB_SHARD_KEY, store: memoryDb },
      ],
      memoryDbGate: gate,
      archive,
    });
    const asked = () =>
      Object.entries(statements)
        .filter(([, sent]) => sent.length > 0)
        .map(([name]) => name)
        .sort();
    const forget = () => Object.values(statements).forEach((sent) => (sent.length = 0));
    return { router, memoryDb, archive, asked, forget };
  }

  const createdRun = async (store: ActiveRunStore | PostgresRunStore) => {
    const runId = generation3RunId();
    await store.createRun(buildActiveRunCreateInput(runId));
    return { id: runId, friendlyId: `run_${runId}`, environmentId: `env_${runId}` };
  };
  const ids = (rows: unknown) => (rows as Array<{ id: string }>).map((row) => row.id).sort();

  // Catches: a findRuns by friendly ids of generation 3 runs also sending those ids to Postgres, or
  // not answering the runs the store under m holds, or dropping the caller's other conditions.
  storesTest(
    "answers from the store under m alone, with the caller's predicate kept",
    async ({ legacyPrisma, newPrisma, shardPrismas }) => {
      const { router, memoryDb, asked, forget } = stores({ legacyPrisma, newPrisma, shardPrismas });
      const [first, second, single] = [
        await createdRun(memoryDb),
        await createdRun(memoryDb),
        await createdRun(memoryDb),
      ];
      forget();

      expect(
        ids(
          await router.findRuns({
            where: { friendlyId: { in: [first.friendlyId, second.friendlyId] } },
          })
        )
      ).toEqual(ids([first, second]));
      expect(
        ids(
          await router.findRuns({
            where: {
              friendlyId: { in: [first.friendlyId, second.friendlyId] },
              runtimeEnvironmentId: first.environmentId,
            },
          })
        )
      ).toEqual([first.id]);
      expect(ids(await router.findRuns({ where: { friendlyId: single.friendlyId } }))).toEqual([
        single.id,
      ]);
      expect(asked()).toEqual([]);

      // A set that also names a run of another store is asked of every store, as before.
      const other = `run_${generateRunOpsIdV2("a")}`;
      expect(
        ids(await router.findRuns({ where: { friendlyId: { in: [first.friendlyId, other] } } }))
      ).toEqual([first.id]);
      expect(asked()).toEqual(["a", "legacy", "new"]);
    }
  );

  // Catches: the friendly id shortcut replacing the caller's own `id` bound with the run's id, so
  // a run the bound excludes is answered. Unnarrowed, the predicate is read as any open read is: the
  // store under m refuses a bound on `id` it cannot evaluate.
  storesTest(
    "keeps the caller's id constraint",
    async ({ legacyPrisma, newPrisma, shardPrismas }) => {
      const { router, memoryDb } = stores({ legacyPrisma, newPrisma, shardPrismas });
      const run = await createdRun(memoryDb);

      const answer = await router
        .findRuns({ where: { friendlyId: run.friendlyId, id: { gt: run.id } } })
        .catch((error: unknown) => error);
      expect(answer).toBeInstanceOf(ActiveRunStoreUnsupportedError);
      expect((answer as ActiveRunStoreUnsupportedError).message).toContain("where.id");
    }
  );

  // Catches: the friendly id shortcut skipping a registered archive whose read flags are on, so a
  // run removed from the store under m after archival is not answered; or asking it with them off.
  storesTest(
    "asks the archive when its read flags are on",
    async ({ legacyPrisma, newPrisma, shardPrismas }) => {
      const prismas = { legacyPrisma, newPrisma, shardPrismas };
      const flagsOn = stores(prismas, { archiveFlagsOn: true });
      const archived = await createdRun(flagsOn.archive!);
      const held = await createdRun(flagsOn.memoryDb);
      flagsOn.forget();

      expect(
        ids(
          await flagsOn.router.findRuns({
            where: { friendlyId: { in: [archived.friendlyId, held.friendlyId] } },
          })
        )
      ).toEqual(ids([archived, held]));
      expect(flagsOn.asked()).toEqual(["archive"]);

      const flagsOff = stores(prismas, { archiveFlagsOn: false });
      expect(
        ids(
          await flagsOff.router.findRuns({ where: { friendlyId: { in: [archived.friendlyId] } } })
        )
      ).toEqual([]);
      expect(flagsOff.asked()).toEqual([]);
    }
  );
});
