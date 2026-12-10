// Where a keyed standalone token's idempotency lookups run, with the waitpoint store on.
//
// Topology: legacy + new + gen-2 shard `a`, each its own database. Every store has a writer, a
// separate replica client and a key-transaction lane, and each logs its SQL, so a test can count
// the `(environmentId, idempotencyKey)` lookups by database and role. Shard `a`'s replica is a
// different, empty database: it never sees a write, like a replica that lags forever.
//
// A keyed create reads each store's primary once, across placements, so a key made before a flag
// or placement change is still found. Replicas are never read: a lagging replica's miss would let a
// second token take the key. Idempotency keys can live for ever (no TTL means no expiry), and env
// placement also moves on mint-kind and mint-shard flips, so the cross-placement search has no safe
// cut-off. The owner's primary is then read once more, under the key's advisory lock, and only once.

import {
  makeNShardRunOpsPostgresTest,
  network,
  redisContainer,
  redisOptions,
} from "@internal/testcontainers";
import {
  markReadReplicaClient,
  PostgresRunStore,
  RedisSnapshotStore,
  RoutingRunStore,
  WAITPOINT_KEY_TRANSACTION_POOL_SIZE,
  WaitpointKeyTransactionLane,
  registerWaitpointKeyTransactionLane,
} from "@internal/run-store";
import { RunOpsPrismaClient } from "@internal/run-ops-database";
import { resolveShard } from "@trigger.dev/core/v3/isomorphic";
import { PrismaClient } from "@trigger.dev/database";
import { describe, expect } from "vitest";
import { WaitpointStoreCoordinator } from "../waitpointCoordinator/storeCoordinator.js";
import { makeEngine } from "./utils/storeRunWaitpointLifecycleFixtures.js";

const shardTest = makeNShardRunOpsPostgresTest(2).extend<{
  redisContainer: any;
  redisOptions: any;
}>({
  network,
  redisContainer,
  redisOptions,
});

type Role = "writer" | "replica" | "lane";
type Db = "legacy" | "new" | "a";
type Counts = Record<`${Db}.${Role}`, number>;

// The finding's query: `... WHERE ("environmentId" = $1 AND "idempotencyKey" = $2) LIMIT $3
// OFFSET $4`. Prisma's upsert pre-read has no LIMIT, so it does not match.
function isKeyLookup(sql: string): boolean {
  return (
    /^\s*SELECT/i.test(sql) &&
    /LIMIT \$\d+ OFFSET \$\d+\s*$/.test(sql) &&
    /"Waitpoint"/.test(sql) &&
    /"environmentId"\s*=\s*\$\d+/.test(sql) &&
    /"idempotencyKey"\s*=\s*\$\d+/.test(sql)
  );
}

function makeCounter() {
  const counts = {} as Counts;
  const reset = () => {
    for (const db of ["legacy", "new", "a"] as const)
      for (const role of ["writer", "replica", "lane"] as const) counts[`${db}.${role}`] = 0;
  };
  reset();
  const attach = (client: any, label: `${Db}.${Role}`) => {
    client.$on("query", (e: { query: string }) => {
      if (isKeyLookup(e.query)) counts[label]++;
    });
    return client;
  };
  return { counts, reset, attach };
}

const LOG = { log: [{ emit: "event" as const, level: "query" as const }] };

async function seedEnv(prisma: PrismaClient, suffix: string) {
  const organization = await prisma.organization.create({
    data: { title: `Org ${suffix}`, slug: `org-${suffix}` },
  });
  const project = await prisma.project.create({
    data: {
      name: `Project ${suffix}`,
      slug: `project-${suffix}`,
      externalRef: `proj_${suffix}`,
      organizationId: organization.id,
    },
  });
  const environment = await prisma.runtimeEnvironment.create({
    data: {
      type: "PRODUCTION",
      slug: `prod-${suffix}`,
      projectId: project.id,
      organizationId: organization.id,
      apiKey: `tr_prod_${suffix}`,
      pkApiKey: `pk_prod_${suffix}`,
      shortcode: `short_${suffix}`,
      maximumConcurrencyLimit: 10,
    },
  });
  return { organization, project, environment };
}

describe("keyed standalone token lookups with the waitpoint store on", () => {
  for (const tokensInStore of [false, true]) {
    shardTest(
      `read each primary once across placements and the owner's locked row once (tokens in store: ${tokensInStore})`,
      async ({ legacyPrisma, legacyUri, newUri, shardUris, redisOptions }) => {
        const { counts, reset, attach } = makeCounter();
        const closers: Array<() => Promise<unknown>> = [];
        const legacyClient = (url: string) => {
          const c = new PrismaClient({ datasources: { db: { url } }, ...LOG });
          closers.push(() => c.$disconnect());
          return c;
        };
        const runOpsClient = (url: string) => {
          const c = new RunOpsPrismaClient({ datasources: { db: { url } }, ...LOG });
          closers.push(() => c.$disconnect());
          return c;
        };
        const lane = (writer: object, db: Db, url: string, make: (u: string) => any) => {
          const laneUrl = new URL(url);
          laneUrl.searchParams.set("connection_limit", String(WAITPOINT_KEY_TRANSACTION_POOL_SIZE));
          const l = new WaitpointKeyTransactionLane(() =>
            attach(make(laneUrl.toString()), `${db}.lane`)
          );
          registerWaitpointKeyTransactionLane(writer, l);
          closers.push(() => l.close());
        };
        const store = (
          db: Db,
          writerUrl: string,
          replicaUrl: string,
          make: (u: string) => any,
          schemaVariant: "legacy" | "dedicated"
        ) => {
          const writer = attach(make(writerUrl), `${db}.writer`);
          const replica = markReadReplicaClient(attach(make(replicaUrl), `${db}.replica`));
          // PostgresRunStore looks its lane up when it is built.
          lane(writer, db, writerUrl, make);
          return new PostgresRunStore({
            prisma: writer as never,
            readOnlyPrisma: replica as never,
            schemaVariant,
          });
        };

        const router = new RoutingRunStore({
          legacy: store("legacy", legacyUri, legacyUri, legacyClient, "legacy"),
          new: store("new", newUri, newUri, runOpsClient, "dedicated"),
          // Shard a's replica is another, empty database: every replica read misses.
          shards: [
            {
              key: "a",
              store: store("a", shardUris[0]!, shardUris[1]!, runOpsClient, "dedicated"),
            },
          ],
          resolveShard,
        });
        const snapshots = new RedisSnapshotStore({ redisOptions, completedTtlMs: 60000 });
        const waitpointStore = new WaitpointStoreCoordinator({ redisOptions });
        let enabled = false;
        const env = await seedEnv(legacyPrisma, `kl${tokensInStore ? "on" : "off"}`);
        const engine = makeEngine(legacyPrisma, redisOptions, {
          runStore: router,
          store: waitpointStore,
          snapshotStore: snapshots,
          workerDisabled: true,
          isWaitpointStoreEnabled: () => enabled,
        });
        const create = (
          idempotencyKey: string,
          placement: { standaloneResidency: "NEW" | "LEGACY"; standaloneShardKey?: string }
        ) =>
          engine.createManualWaitpoint({
            environmentId: env.environment.id,
            projectId: env.project.id,
            organizationId: env.organization.id,
            idempotencyKey,
            standaloneStoreEligible: tokensInStore,
            ...placement,
          });
        const shardA = { standaloneResidency: "NEW" as const, standaloneShardKey: "a" };

        try {
          // A key made with the store off, while the env minted on legacy.
          const preFlip = await create("pre-flip", { standaloneResidency: "LEGACY" });
          expect(preFlip.isCached).toBe(false);
          enabled = true;

          reset();
          const fresh = await create("fresh", shardA);
          expect(fresh.isCached).toBe(false);
          const afterFresh = { ...counts };

          reset();
          const again = await create("fresh", shardA);
          expect(again).toMatchObject({ isCached: true, waitpoint: { id: fresh.waitpoint.id } });
          const afterDuplicate = { ...counts };

          reset();
          const moved = await create("pre-flip", shardA);
          expect(moved).toMatchObject({ isCached: true, waitpoint: { id: preFlip.waitpoint.id } });
          const afterPreFlip = { ...counts };

          // One primary read per store, one locked read on the owner's primary, no replica read.
          const expected = {
            "legacy.writer": 1,
            "legacy.replica": 0,
            "legacy.lane": 0,
            "new.writer": 1,
            "new.replica": 0,
            "new.lane": 0,
            "a.writer": 1,
            "a.replica": 0,
            "a.lane": 1,
          };
          expect(afterFresh).toEqual(expected);
          // A token made on the owner (store off for tokens) is found by its primary read before
          // any claim. A store token is found by the store's key reservation under the claim.
          expect(afterDuplicate).toEqual(tokensInStore ? expected : { ...expected, "a.lane": 0 });
          // Found on the legacy primary before any claim: no lane transaction at all.
          expect(afterPreFlip).toEqual({ ...expected, "a.lane": 0 });
        } finally {
          await engine.quit();
          await waitpointStore.quit();
          await snapshots.quit();
          for (const close of closers) await close();
        }
      }
    );
  }
});
