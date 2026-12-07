/**
 * The active run store against its counterpart, the run-ops Postgres store, row by row.
 *
 * `DIFFERENTIAL_CASES` is one table. Each row is one test: it runs `run` once against the
 * counterpart (`PostgresRunStore` with the dedicated schema, on its own run-ops database) and once
 * against the active run store (on a local cluster), with one fresh run id of a run born in MemoryDB
 * shared by both, and asserts that the two outcomes are equal after `normalizeDifferentialOutcome`.
 *
 * Adding a row: give it a `name`, the behaviour `group` it belongs to, and a `run` that calls the
 * store it is given and returns what the comparison should cover (the operation's answer, or an
 * object of several answers, such as a write's answer and a read after it). Only the store's
 * interface may be used; the row never reaches into either store's storage.
 *
 * A row must complete on both stores. A row whose answer is an error (a read that throws for a
 * missing run) sets `throws: true`, and must then throw on both. Two errors are equal answers only
 * in such a row: in any other, an error that escapes `run` fails the test, however the two compare.
 *
 * What is normalised:
 * - an error that escapes `run` becomes `{ error, code }`: `error` is "PrismaClientKnownRequestError"
 *   when it is an instance of the control-plane Prisma class and "other" otherwise, `code` its code
 *   or undefined;
 * - every `updatedAt`, and every `createdAt`, that is a `Date` within 60 seconds of the test's clock
 *   becomes "<updatedAt>" or "<createdAt>". A create default and the time a write stamps differ
 *   between the stores by nature. A row whose input sets `createdAt` sets a time far from the clock,
 *   so it is compared as given.
 * Nothing else is normalised. A later row may add a normalisation the project allows (ids,
 * timestamps, corrected error statuses) and changes neither the case type nor the rules above.
 *
 * Where the two stores refuse with error classes that differ by nature (a value Postgres refuses at
 * the database, which the active run store refuses before any command), the row catches the error
 * itself and returns `{ refused: boolean, held: boolean }`: whether the call was refused, and whether
 * the store holds the run afterwards. A read the active run store does not serve must be refused
 * with `ActiveRunStoreUnsupportedError`; any other error from it escapes the row.
 */
import { createRedisClusterClient, type Cluster } from "@internal/redis";
import {
  hasLocalRedisServer,
  heteroRunOpsPostgresTest,
  startLocalRedisCluster,
  type LocalRedisCluster,
} from "@internal/testcontainers";
import { Prisma } from "@trigger.dev/database";
import { afterAll, beforeAll, describe, expect } from "vitest";
import { PostgresRunStore } from "../PostgresRunStore.js";
import {
  buildActiveRunCreateInput,
  generation3RunId,
  minimalCreateRunData,
} from "../testFixtures/activeRunFixtures.js";
import type { CreateRunData, RunStore } from "../types.js";
import { ActiveRunStore } from "./activeRunStore.js";
import { ActiveRunStoreUnsupportedError } from "./errors.js";

type DifferentialCase = {
  name: string;
  /** The behaviour group (Create, Reads by id, ...) the row belongs to. */
  group: string;
  run: (store: RunStore, runId: string) => Promise<unknown>;
  /** The row's answer is an error: `run` must throw on both stores. */
  throws?: true;
};

function errorOutcome(error: unknown) {
  return {
    error:
      error instanceof Prisma.PrismaClientKnownRequestError
        ? "PrismaClientKnownRequestError"
        : "other",
    code: (error as { code?: unknown } | null)?.code,
  };
}

async function outcomeOf(call: () => Promise<unknown>): Promise<unknown> {
  try {
    return await call();
  } catch (error) {
    return errorOutcome(error);
  }
}

// The outcome of a row's `run`, and whether it threw.
async function settledRun(
  call: () => Promise<unknown>
): Promise<{ threw: boolean; outcome: unknown }> {
  try {
    return { threw: false, outcome: await call() };
  } catch (error) {
    return { threw: true, outcome: errorOutcome(error) };
  }
}

const NOW_WINDOW_MS = 60_000;

function normalizeDifferentialOutcome(value: unknown, clock: number): unknown {
  if (Array.isArray(value)) return value.map((item) => normalizeDifferentialOutcome(item, clock));
  if (value === null || typeof value !== "object" || value instanceof Date) return value;
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    const stamped =
      (key === "updatedAt" || key === "createdAt") &&
      item instanceof Date &&
      Math.abs(item.getTime() - clock) <= NOW_WINDOW_MS;
    result[key] = stamped ? `<${key}>` : normalizeDifferentialOutcome(item, clock);
  }
  return result;
}

// A refusal whose error class differs by nature between the stores.
async function refusalOutcome(store: RunStore, runId: string, call: () => Promise<unknown>) {
  const refused = await call().then(
    () => false,
    () => true
  );
  const held = (await store.findRun({ id: runId })) !== null;
  return { refused, held };
}

// A read refusal. Postgres rejects the shape with an error of its own. The active run store must
// reject it with `ActiveRunStoreUnsupportedError`: any other error escapes the row and fails it.
async function readRefusalOutcome(store: RunStore, runId: string, call: () => Promise<unknown>) {
  const refused = await call().then(
    () => false,
    (error: unknown) => {
      if (store instanceof ActiveRunStore && !(error instanceof ActiveRunStoreUnsupportedError)) {
        throw error;
      }
      return true;
    }
  );
  const held = (await store.findRun({ id: runId })) !== null;
  return { refused, held };
}

const created = (store: RunStore, runId: string) =>
  store.createRun(buildActiveRunCreateInput(runId));

// A read after a create of the run with every supported field.
function readCase(name: string, read: (store: RunStore, runId: string) => Promise<unknown>) {
  return {
    name,
    group: "Reads by id",
    run: async (store: RunStore, runId: string) => {
      await created(store, runId);
      return read(store, runId);
    },
  };
}

function refusedCreateCase(name: string, data: Partial<CreateRunData>): DifferentialCase {
  return {
    name,
    group: "Create",
    run: (store, runId) =>
      refusalOutcome(store, runId, () =>
        store.createRun(buildActiveRunCreateInput(runId, { data }))
      ),
  };
}

const DIFFERENTIAL_CASES: DifferentialCase[] = [
  {
    name: "createRun with every supported field, read back by id",
    group: "Create",
    run: async (store, runId) => ({
      created: await created(store, runId),
      read: await store.findRun({ id: runId }),
    }),
  },
  {
    name: "createRun with the create defaults, read back by id",
    group: "Create",
    run: async (store, runId) => ({
      created: await store.createRun({
        data: { ...minimalCreateRunData(runId), friendlyId: `run_${runId}` },
        snapshot: buildActiveRunCreateInput(runId).snapshot,
      }),
      read: await store.findRun({ id: runId }),
    }),
  },
  {
    name: "createRun with a held run id",
    group: "Create",
    run: async (store, runId) => {
      const first = await created(store, runId);
      const second = await outcomeOf(() =>
        store.createRun(buildActiveRunCreateInput(runId, { data: { payload: '{"second":1}' } }))
      );
      const read = await store.findRun({ id: runId });
      const { associatedWaitpoint, ...firstRow } = first;
      return { second, read, readEqualsFirst: JSON.stringify(read) === JSON.stringify(firstRow) };
    },
  },
  refusedCreateCase("createRun with U+0000 in payload", { payload: "a\u0000b" }),
  refusedCreateCase("createRun with U+0000 in a context string", { context: { note: "a\u0000b" } }),
  refusedCreateCase("createRun with maxDurationInSeconds 2147483648", {
    maxDurationInSeconds: 2_147_483_648,
  }),
  refusedCreateCase("createRun with createdAt NaN", { createdAt: new Date(NaN) }),
  readCase("findRun by id", (store, runId) => store.findRun({ id: runId })),
  readCase("findRun by public id", (store, runId) => store.findRun({ friendlyId: `run_${runId}` })),
  readCase("findRun by id equals", (store, runId) => store.findRun({ id: { equals: runId } })),
  readCase("findRun by public id equals", (store, runId) =>
    store.findRun({ friendlyId: { equals: `run_${runId}` } })
  ),
  readCase("findRun by a public id without its prefix", (store, runId) =>
    store.findRun({ friendlyId: runId })
  ),
  readCase("findRun with a select of three columns", (store, runId) =>
    store.findRun({ id: runId }, { select: { status: true, taskIdentifier: true, payload: true } })
  ),
  readCase("findRun with include associatedWaitpoint", (store, runId) =>
    store.findRun({ id: runId }, { include: { associatedWaitpoint: true } })
  ),
  readCase("findRun with a matching runtimeEnvironmentId", (store, runId) =>
    store.findRun({ id: runId, runtimeEnvironmentId: `env_${runId}` })
  ),
  readCase("findRun with a non-matching runtimeEnvironmentId", (store, runId) =>
    store.findRun({ id: runId, runtimeEnvironmentId: "env_other" })
  ),
  readCase("findRun with a matching status in", (store, runId) =>
    store.findRun({ id: runId, status: { in: ["PENDING", "PENDING_VERSION"] } })
  ),
  readCase("findRun with a non-matching status in", (store, runId) =>
    store.findRun({ id: runId, status: { in: ["EXECUTING", "COMPLETED_SUCCESSFULLY"] } })
  ),
  {
    // Postgres compares a DateTime at microseconds and the column holds milliseconds.
    name: "findRun with a DateTime equals string carrying microseconds",
    group: "Reads by id",
    run: async (store, runId) => {
      await store.createRun(
        buildActiveRunCreateInput(runId, {
          data: { queuedAt: new Date("2026-03-01T10:00:00.108Z") },
        })
      );
      const microsecondPast = await store.findRun(
        { id: runId, queuedAt: { equals: "2026-03-01T10:00:00.108123Z" } },
        { select: { id: true } }
      );
      const zeroMicroseconds = await store.findRun(
        { id: runId, queuedAt: { equals: "2026-03-01T10:00:00.108000Z" } },
        { select: { id: true } }
      );
      return {
        microsecondPastFound: microsecondPast !== null,
        zeroMicrosecondsFound: zeroMicroseconds !== null,
      };
    },
  },
  readCase("findRunOnPrimary by id", (store, runId) => store.findRunOnPrimary({ id: runId })),
  readCase("findRunOrThrow for the run", (store, runId) => store.findRunOrThrow({ id: runId })),
  {
    name: "findRunOrThrow for an unknown id",
    group: "Reads by id",
    run: (store, runId) => store.findRunOrThrow({ id: runId }),
    throws: true,
  },
  {
    name: "findRun for an unknown id",
    group: "Reads by id",
    run: (store, runId) => store.findRun({ id: runId }),
  },
  readCase("findRun with a select naming runtimeEnvironment", (store, runId) =>
    readRefusalOutcome(store, runId, () =>
      store.findRun({ id: runId }, { select: { id: true, runtimeEnvironment: true } })
    )
  ),
  {
    name: "findRun for an unknown id with a select naming runtimeEnvironment",
    group: "Reads by id",
    run: (store, runId) =>
      readRefusalOutcome(store, runId, () =>
        store.findRun({ id: runId }, { select: { id: true, runtimeEnvironment: true } })
      ),
  },
  {
    name: "findRun for an unknown id with an include naming runtimeEnvironment",
    group: "Reads by id",
    run: (store, runId) =>
      readRefusalOutcome(store, runId, () =>
        store.findRun({ id: runId }, { include: { runtimeEnvironment: true } })
      ),
  },
  {
    name: "findRun for an unknown id with a where naming runtimeEnvironment",
    group: "Reads by id",
    run: (store, runId) =>
      readRefusalOutcome(store, runId, () =>
        store.findRun({ id: runId, runtimeEnvironment: { id: "env_other" } })
      ),
  },
  {
    name: "findRun for a public id without its prefix with a select naming runtimeEnvironment",
    group: "Reads by id",
    run: (store, runId) =>
      readRefusalOutcome(store, runId, () =>
        store.findRun({ friendlyId: runId }, { select: { id: true, runtimeEnvironment: true } })
      ),
  },
];

async function startActiveRunCluster(): Promise<{ cluster: LocalRedisCluster; client: Cluster }> {
  const cluster = await startLocalRedisCluster();
  const client = createRedisClusterClient({ nodes: cluster.nodes });
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      await client.set("{probe}ready", "1");
      return { cluster, client };
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

describe.skipIf(!hasLocalRedisServer())(
  "active run store against the run-ops Postgres store",
  () => {
    let cluster: LocalRedisCluster;
    let client: Cluster;

    beforeAll(async () => {
      ({ cluster, client } = await startActiveRunCluster());
    });

    afterAll(async () => {
      await client?.quit();
      await cluster?.stop();
    });

    for (const differentialCase of DIFFERENTIAL_CASES) {
      // Catches: an answer of the active run store that differs from the run-ops Postgres store's,
      // and a row meant to complete that fails on both stores alike.
      heteroRunOpsPostgresTest(
        `${differentialCase.group}: ${differentialCase.name}`,
        async ({ prisma17 }) => {
          const counterpart = new PostgresRunStore({
            prisma: prisma17 as never,
            readOnlyPrisma: prisma17 as never,
            schemaVariant: "dedicated",
          });
          const store = new ActiveRunStore({ client });
          const runId = generation3RunId();
          const clock = Date.now();
          const expected = await settledRun(() => differentialCase.run(counterpart, runId));
          const actual = await settledRun(() => differentialCase.run(store, runId));
          // Equal errors are not equal answers in a row meant to complete.
          const threw = differentialCase.throws === true;
          expect(expected, "the counterpart's outcome").toMatchObject({ threw });
          expect(actual, "the active run store's outcome").toMatchObject({ threw });
          expect(normalizeDifferentialOutcome(actual.outcome, clock)).toEqual(
            normalizeDifferentialOutcome(expected.outcome, clock)
          );
        }
      );
    }
  }
);
