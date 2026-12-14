import { assertNonNullable, redisTest, type StartedRedisContainer } from "@internal/testcontainers";
import { createRedisClient } from "@internal/redis";
import { trace } from "@internal/tracing";
import { FairQueueSelectionStrategy } from "../fairQueueSelectionStrategy.js";
import { RunQueue } from "../index.js";
import { RunQueueFullKeyProducer } from "../keyProducer.js";
import type { InputPayload } from "../types.js";
import { setTimeout } from "node:timers/promises";
import { createServer, connect, type AddressInfo, type Socket } from "node:net";
import { Decimal } from "@trigger.dev/database";

const testOptions = {
  name: "rq",
  tracer: trace.getTracer("rq"),
  workers: 1,
  defaultEnvConcurrency: 25,
  dequeueBlockingTimeoutSeconds: 1,
  retryOptions: {
    maxAttempts: 5,
    factor: 1.1,
    minTimeoutInMs: 100,
    maxTimeoutInMs: 1_000,
    randomize: true,
  },
  keys: new RunQueueFullKeyProducer(),
};

const authenticatedEnvDev = {
  id: "e1234",
  type: "DEVELOPMENT" as const,
  maximumConcurrencyLimit: 10,
  concurrencyLimitBurstFactor: new Decimal(2.0),
  project: { id: "p1234" },
  organization: { id: "o1234" },
};

const messageDev: InputPayload = {
  runId: "r4321",
  taskIdentifier: "task/my-task",
  orgId: "o1234",
  projectId: "p1234",
  environmentId: "e4321",
  environmentType: "DEVELOPMENT",
  queue: "task/my-task",
  timestamp: Date.now(),
  attempt: 0,
};

vi.setConfig({ testTimeout: 60_000 });

function setupBlockingPopTest(
  redisContainer: StartedRedisContainer,
  redisOverrides: Record<string, unknown> = {},
  // Read on every pop, so a test can switch them mid-test
  flags: { pool: boolean; deadline: boolean; maxIdle?: number } = { pool: true, deadline: true }
) {
  const redisOptions = {
    keyPrefix: "runqueue:test:",
    host: redisContainer.getHost(),
    port: redisContainer.getPort(),
    ...redisOverrides,
  };
  const queue = new RunQueue({
    ...testOptions,
    masterQueueConsumersDisabled: true,
    blockingPopPoolEnabled: () => flags.pool,
    blockingPopDeadlineEnabled: () => flags.deadline,
    blockingPopPoolMaxIdle: () => flags.maxIdle,
    queueSelectionStrategy: new FairQueueSelectionStrategy({
      redis: redisOptions,
      keys: testOptions.keys,
    }),
    redis: redisOptions,
  });
  const admin = createRedisClient({
    host: redisContainer.getHost(),
    port: redisContainer.getPort(),
  });
  const clientLines = async () => ((await admin.client("LIST")) as string).split("\n");
  return {
    queue,
    admin,
    pop: (blockingPopTimeoutSeconds = 1) =>
      queue.dequeueMessageFromWorkerQueues("test_12345", [{ queue: "main", weight: 1 }], {
        blockingPop: true,
        blockingPopTimeoutSeconds,
      }),
    enqueueRuns: async (prefix: string, count: number) => {
      for (let i = 0; i < count; i++) {
        await queue.enqueueMessage({
          env: authenticatedEnvDev,
          message: {
            ...messageDev,
            runId: `${prefix}-${i}`,
            environmentId: authenticatedEnvDev.id,
          },
          workerQueue: "main",
        });
      }
      await queue.processMasterQueueForEnvironment(authenticatedEnvDev.id, count);
    },
    connectionsReceived: async () =>
      Number(/total_connections_received:(\d+)/.exec(await admin.info("stats"))![1]),
    // CLIENT LIST's cmd is a connection's last command, so this also finds idle pooled ones
    blpopClientIds: async () =>
      (await clientLines())
        .filter((line) => line.includes("cmd=blpop"))
        .map((line) => /id=(\d+)/.exec(line)![1]),
    // Connections blocked in BLPOP right now (flag b)
    blockedClientCount: async () =>
      (await clientLines()).filter((line) => / flags=\S*b/.test(line)).length,
  };
}

/**
 * A TCP proxy in front of Redis that can stop forwarding on a connection without closing it, like
 * a NAT or load balancer that drops a flow without a reset. It also ignores the client's FIN on a
 * blackholed connection, so the client only gets out by destroying its socket.
 */
async function startBlackholeProxy(redisContainer: StartedRedisContainer) {
  const pairs: {
    client: Socket;
    upstream: Socket;
    lastCommand: string;
    blackholed: boolean;
    held?: Buffer[];
    endHeld?: boolean;
  }[] = [];
  const server = createServer({ allowHalfOpen: true }, (client) => {
    const upstream = connect({
      host: redisContainer.getHost(),
      port: redisContainer.getPort(),
      allowHalfOpen: true,
    });
    const pair = { client, upstream, lastCommand: "", blackholed: false };
    pairs.push(pair);
    client.on("data", (chunk) => {
      pair.lastCommand = chunk.toString().toLowerCase();
      if (!pair.blackholed) upstream.write(chunk);
    });
    upstream.on("data", (chunk) => {
      if (pair.held) pair.held.push(chunk);
      else if (!pair.blackholed) client.write(chunk);
    });
    client.on("end", () => {
      if (!pair.blackholed) upstream.end();
    });
    upstream.on("end", () => {
      // TCP delivers Redis's close after its replies: hold it behind held replies too
      if (pair.held) pair.endHeld = true;
      else if (!pair.blackholed) client.end();
    });
    client.on("error", () => {});
    upstream.on("error", () => {});
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => {
      if (!pair.held) client.destroy();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    /** Blackholes every connection whose last command was a BLPOP; returns how many. */
    blackholeBlockingConnections: () => {
      const blocking = pairs.filter((pair) => pair.lastCommand.includes("blpop"));
      for (const pair of blocking) pair.blackholed = true;
      return blocking.length;
    },
    /** Holds Redis's replies on every connection whose last command was a BLPOP; returns how many. */
    holdBlockingReplies: () => {
      const blocking = pairs.filter((pair) => pair.lastCommand.includes("blpop"));
      for (const pair of blocking) pair.held = [];
      return blocking.length;
    },
    /** Delivers the held replies, like a link that was only slow. */
    releaseHeldReplies: () => {
      for (const pair of pairs) {
        for (const chunk of pair.held ?? []) pair.client.write(chunk);
        pair.held = undefined;
        if (pair.endHeld) pair.client.end();
      }
    },
    close: async () => {
      for (const pair of pairs) {
        pair.client.destroy();
        pair.upstream.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("RunQueue blocking pop connection pool", () => {
  // Catches: every blocking pop opening and quitting its own connection
  redisTest("blocking pops reuse a pooled connection", async ({ redisContainer }) => {
    const { queue, admin, pop, enqueueRuns, connectionsReceived, blpopClientIds } =
      setupBlockingPopTest(redisContainer);
    try {
      await enqueueRuns("r-pool", 5);

      // The first pop opens the pooled connection; every later pop reuses it
      expect(await pop()).toBeDefined();
      const before = await connectionsReceived();
      for (let i = 1; i < 5; i++) {
        expect(await pop()).toBeDefined();
      }
      expect(await pop()).toBeUndefined(); // empty queue: BLPOP times out
      expect(await connectionsReceived()).toBe(before);
      expect(await blpopClientIds()).toHaveLength(1);
    } finally {
      await queue.quit();
      await admin.quit();
    }
  });

  // Catches: concurrent blocking pops sharing one connection, or not reused afterwards
  redisTest(
    "concurrent blocking pops each hold their own pooled connection",
    async ({ redisContainer }) => {
      const { queue, admin, pop, connectionsReceived, blpopClientIds } =
        setupBlockingPopTest(redisContainer);
      try {
        const first = Promise.all([pop(3), pop(3), pop(3)]);
        await vi.waitFor(async () => expect(new Set(await blpopClientIds()).size).toBe(3));
        expect(await first).toEqual([undefined, undefined, undefined]);

        const before = await connectionsReceived();
        expect(await Promise.all([pop(3), pop(3), pop(3)])).toEqual([
          undefined,
          undefined,
          undefined,
        ]);
        expect(await connectionsReceived()).toBe(before);
      } finally {
        await queue.quit();
        await admin.quit();
      }
    }
  );

  // Catches: the max-idle setting ignored, or read once instead of on every release
  redisTest(
    "the pool keeps at most blockingPopPoolMaxIdle idle connections",
    async ({ redisContainer }) => {
      const flags = { pool: true, deadline: true, maxIdle: 1 };
      const { queue, admin, pop, connectionsReceived, blpopClientIds } = setupBlockingPopTest(
        redisContainer,
        {},
        flags
      );
      const threePops = async () => {
        const pops = Promise.all([pop(2), pop(2), pop(2)]);
        await vi.waitFor(async () => expect(new Set(await blpopClientIds()).size).toBe(3));
        expect(await pops).toEqual([undefined, undefined, undefined]);
      };
      try {
        await threePops();
        // One kept, two closed: the next three pops open two new connections
        let before = await connectionsReceived();
        await threePops();
        expect(await connectionsReceived()).toBe(before + 2);

        flags.maxIdle = 3;
        await threePops(); // one reused, two new, all three kept
        before = await connectionsReceived();
        await threePops();
        expect(await connectionsReceived()).toBe(before);
      } finally {
        await queue.quit();
        await admin.quit();
      }
    }
  );

  // Catches: a pooled connection dropped while idle being handed out while it reconnects, which
  // stalls the next pop until the reconnect (here 5 s) instead of opening a fresh connection
  redisTest("a pooled connection dropped while idle is not reused", async ({ redisContainer }) => {
    const { queue, admin, pop, enqueueRuns, connectionsReceived, blpopClientIds } =
      setupBlockingPopTest(redisContainer, { retryStrategy: () => 5_000 });
    try {
      expect(await pop()).toBeUndefined(); // pools one connection
      const [pooledId] = await blpopClientIds();
      assertNonNullable(pooledId);
      await admin.client("KILL", "ID", pooledId);

      await enqueueRuns("r-drop", 1);
      const before = await connectionsReceived();
      const started = Date.now();
      expect(await pop(3)).toBeDefined();
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(await connectionsReceived()).toBe(before + 1);
    } finally {
      await queue.quit();
      await admin.quit();
    }
  });

  // Catches: a pop that reuses a pooled connection whose link died silently (no reset) waiting
  // until the kernel gives up on the socket. The BLPOP never reaches Redis, so its timeout never
  // fires; the pop has to give up on its own and must not pool that connection again.
  redisTest(
    "a pop on a pooled connection that silently died gives up after its timeout",
    async ({ redisContainer }) => {
      const proxy = await startBlackholeProxy(redisContainer);
      const { queue, admin, pop, connectionsReceived } = setupBlockingPopTest(redisContainer, {
        host: "127.0.0.1",
        port: proxy.port,
      });
      const workerQueueKey = `runqueue:test:${testOptions.keys.workerQueueKey("main")}`;
      try {
        expect(await pop()).toBeUndefined(); // pools one connection
        expect(proxy.blackholeBlockingConnections()).toBe(1);
        await admin.rpush(workerQueueKey, "late-run");

        const started = performance.now();
        const outcome = await Promise.race([
          pop(1).then((value) => ({ settled: true as const, value })),
          setTimeout(15_000, { settled: false as const, value: undefined }),
        ]);
        const elapsedMs = Math.round(performance.now() - started);
        expect(outcome.settled, `pop still pending after ${elapsedMs} ms`).toBe(true);
        expect(outcome.value).toBeUndefined();
        // 1 s pop timeout plus the 5 s margin
        expect(elapsedMs, "pop gave up too late").toBeLessThan(8_000);
        // The BLPOP never reached Redis, so nothing was taken
        expect(await admin.llen(workerQueueKey)).toBe(1);

        await admin.del(workerQueueKey);
        const before = await connectionsReceived();
        expect(await pop()).toBeUndefined();
        expect(await connectionsReceived(), "the dead connection was pooled again").toBe(
          before + 1
        );
      } finally {
        await queue.quit();
        await admin.quit();
        await proxy.close();
      }
    }
  );

  // Catches: the deadline timer winning against a reply already in the socket after an event-loop
  // stall (Node runs due timers before it reads sockets), which drops a run Redis popped
  redisTest(
    "a reply already received when the event loop stalls past the deadline is delivered",
    async ({ redisContainer }) => {
      const { queue, admin, pop, enqueueRuns, blockedClientCount } =
        setupBlockingPopTest(redisContainer);
      const workerQueueKey = `runqueue:test:${testOptions.keys.workerQueueKey("main")}`;
      try {
        await enqueueRuns("r-stall", 1);
        const messageKey = await admin.lpop(workerQueueKey);
        assertNonNullable(messageKey);

        const started = performance.now();
        const inFlight = pop(1); // deadline at 6 s
        await vi.waitFor(async () => expect(await blockedClientCount()).toBe(1));
        // Sent without waiting: Redis pops the run while this process is stalled
        void admin.rpush(workerQueueKey, messageKey);
        while (performance.now() < started + 6_500) {}

        const dequeued = await inFlight;
        expect(dequeued?.messageId, "the stall dropped the popped run").toBe("r-stall-0");
      } finally {
        await queue.quit();
        await admin.quit();
      }
    }
  );

  // Catches: a run whose reply arrives after the deadline gave up left off every queue
  redisTest(
    "a run whose reply arrives after the deadline is put back on its worker queue",
    async ({ redisContainer }) => {
      const proxy = await startBlackholeProxy(redisContainer);
      const { queue, admin, pop, enqueueRuns, blockedClientCount } = setupBlockingPopTest(
        redisContainer,
        { host: "127.0.0.1", port: proxy.port }
      );
      const workerQueueKey = `runqueue:test:${testOptions.keys.workerQueueKey("main")}`;
      try {
        await enqueueRuns("r-late", 1);
        const messageKey = await admin.lpop(workerQueueKey);
        assertNonNullable(messageKey);

        const inFlight = pop(1); // deadline at 6 s
        await vi.waitFor(async () => expect(await blockedClientCount()).toBe(1));
        expect(proxy.holdBlockingReplies()).toBe(1);
        await admin.rpush(workerQueueKey, messageKey);
        await vi.waitFor(async () => expect(await admin.llen(workerQueueKey)).toBe(0));

        expect(await inFlight, "the pop should give up at its deadline").toBeUndefined();
        proxy.releaseHeldReplies();
        await vi.waitFor(async () => expect(await admin.llen(workerQueueKey)).toBe(1), {
          timeout: 3_000,
        });
        const redelivered = await pop();
        expect(redelivered?.messageId).toBe("r-late-0");
        expect(redelivered?.message.attempt, "the requeue used up a dequeue attempt").toBe(0);
      } finally {
        await queue.quit();
        await admin.quit();
        await proxy.close();
      }
    }
  );

  // Catches: a late reply putting back a run that finished or was cancelled while its reply was
  // on the way, leaving a worker-queue entry with no message
  redisTest(
    "a late reply for a run whose message is gone is not put back",
    async ({ redisContainer }) => {
      const proxy = await startBlackholeProxy(redisContainer);
      const { queue, admin, pop, enqueueRuns, blockedClientCount } = setupBlockingPopTest(
        redisContainer,
        { host: "127.0.0.1", port: proxy.port }
      );
      const workerQueueKey = `runqueue:test:${testOptions.keys.workerQueueKey("main")}`;
      try {
        await enqueueRuns("r-gone", 1);
        const messageKey = await admin.lpop(workerQueueKey);
        assertNonNullable(messageKey);

        const inFlight = pop(1); // deadline at 6 s
        await vi.waitFor(async () => expect(await blockedClientCount()).toBe(1));
        expect(proxy.holdBlockingReplies()).toBe(1);
        await admin.rpush(workerQueueKey, messageKey);
        await vi.waitFor(async () => expect(await admin.llen(workerQueueKey)).toBe(0));

        expect(await inFlight).toBeUndefined();
        await admin.del(`runqueue:test:${messageKey}`);
        proxy.releaseHeldReplies();
        await setTimeout(1_500);
        expect(await admin.llen(workerQueueKey), "a run with no message was put back").toBe(0);
      } finally {
        await queue.quit();
        await admin.quit();
        await proxy.close();
      }
    }
  );

  // Catches: a pop timeout too long for a Node timer turning the deadline into a 1 ms one, which
  // cuts a healthy pop before Redis can answer
  redisTest(
    "a pop timeout past Node's timer limit still waits for a run",
    async ({ redisContainer }) => {
      const { queue, admin, pop, enqueueRuns } = setupBlockingPopTest(redisContainer);
      try {
        const inFlight = pop(2_147_479); // timeout * 1000 + margin is past 2^31 - 1 ms
        await setTimeout(200); // proves the pop did not give up early
        await enqueueRuns("r-long", 1);
        expect(await inFlight, "the pop gave up before the run arrived").toBeDefined();
      } finally {
        await queue.quit();
        await admin.quit();
      }
    }
  );

  // Catches: the pool flag ignored, or pooled connections left open once it is switched off
  redisTest(
    "with the pool flag off, each pop opens its own connection and pooled ones are closed",
    async ({ redisContainer }) => {
      const flags = { pool: true, deadline: true };
      const { queue, admin, pop, connectionsReceived, blpopClientIds } = setupBlockingPopTest(
        redisContainer,
        {},
        flags
      );
      try {
        expect(await pop()).toBeUndefined(); // pools one connection
        const [pooledId] = await blpopClientIds();
        assertNonNullable(pooledId);

        flags.pool = false;
        const before = await connectionsReceived();
        expect(await pop()).toBeUndefined();
        expect(await pop()).toBeUndefined();
        expect(await connectionsReceived()).toBe(before + 2);
        await vi.waitFor(async () => expect(await blpopClientIds()).toHaveLength(0));
      } finally {
        await queue.quit();
        await admin.quit();
      }
    }
  );

  // Catches: the pool used without the deadline. A pooled connection can die silently, and
  // without the deadline a pop on it never returns, so the pool needs both flags.
  redisTest("with the deadline flag off, the pool stays off", async ({ redisContainer }) => {
    const { queue, admin, pop, connectionsReceived, blpopClientIds } = setupBlockingPopTest(
      redisContainer,
      {},
      { pool: true, deadline: false }
    );
    try {
      const before = await connectionsReceived();
      expect(await pop()).toBeUndefined();
      expect(await pop()).toBeUndefined();
      expect(await connectionsReceived()).toBe(before + 2);
      await vi.waitFor(async () => expect(await blpopClientIds()).toHaveLength(0));
    } finally {
      await queue.quit();
      await admin.quit();
    }
  });

  // Catches: a pop with no deadline (timeout 0 blocks until a run arrives) pooled anyway
  redisTest("a pop with no deadline is not pooled", async ({ redisContainer }) => {
    const { queue, admin, pop, enqueueRuns, blpopClientIds, blockedClientCount } =
      setupBlockingPopTest(redisContainer);
    try {
      const inFlight = pop(0);
      await vi.waitFor(async () => expect(await blockedClientCount()).toBe(1));
      await enqueueRuns("r-no-deadline", 1);
      expect(await inFlight).toBeDefined();
      await vi.waitFor(async () => expect(await blpopClientIds()).toHaveLength(0));
    } finally {
      await queue.quit();
      await admin.quit();
    }
  });

  // Catches: the deadline applied with its flag off. Off, a pop whose reply never arrives keeps
  // waiting, as it did before the deadline existed.
  redisTest(
    "with the deadline flag off, a pop whose reply is lost keeps waiting",
    async ({ redisContainer }) => {
      const proxy = await startBlackholeProxy(redisContainer);
      const { queue, admin, pop, blockedClientCount } = setupBlockingPopTest(
        redisContainer,
        { host: "127.0.0.1", port: proxy.port },
        { pool: false, deadline: false }
      );
      try {
        const inFlight = pop(1).then(() => "settled" as const);
        await vi.waitFor(async () => expect(await blockedClientCount()).toBe(1));
        expect(proxy.blackholeBlockingConnections()).toBe(1); // drops Redis's timeout reply
        // Past the 1 s timeout plus the 5 s margin: with the flag on the pop would have returned
        const outcome = await Promise.race([inFlight, setTimeout(7_000, "pending" as const)]);
        expect(outcome).toBe("pending");
      } finally {
        await queue.quit();
        await admin.quit();
        await proxy.close();
      }
    }
  );

  // Catches: quit() leaving pooled connections open, or a pop in flight at quit() being pooled
  redisTest(
    "quit() closes pooled connections and the one a pop is using",
    async ({ redisContainer }) => {
      const { queue, admin, pop, blpopClientIds, blockedClientCount } =
        setupBlockingPopTest(redisContainer);
      try {
        await Promise.all([pop(), pop()]); // pools two connections
        expect(await blpopClientIds()).toHaveLength(2);
        const inFlight = pop(2);
        await vi.waitFor(async () => expect(await blockedClientCount()).toBe(1));

        await queue.quit();
        expect(await inFlight).toBeUndefined();
        // No blocking-pop connection is left: none pooled, none from the pop in flight
        await vi.waitFor(async () => expect(await blpopClientIds()).toHaveLength(0));
      } finally {
        await admin.quit();
      }
    }
  );

  // Catches: a long-idle pooled connection being reused, when the link may have been dropped
  // silently and a BLPOP on it would hang until TCP gives up
  redisTest("a pooled connection idle too long is replaced", async ({ redisContainer }) => {
    const { queue, admin, pop, connectionsReceived, blpopClientIds } =
      setupBlockingPopTest(redisContainer);
    try {
      expect(await pop()).toBeUndefined(); // pools one connection
      const [staleId] = await blpopClientIds();

      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 31_000 });
      const before = await connectionsReceived();
      expect(await pop()).toBeUndefined();
      expect(await connectionsReceived()).toBe(before + 1);
      await vi.waitFor(async () => expect(await blpopClientIds()).not.toContain(staleId));
    } finally {
      vi.useRealTimers();
      await queue.quit();
      await admin.quit();
    }
  });

  // Catches: quit() leaving a pop blocked server-side (QUIT waits behind BLPOP), so its connection
  // never goes away and a run pushed later is popped for a caller that is gone. Redis drops the
  // client shortly after the socket closes, so the push waits for that rather than racing it.
  redisTest("a pop in flight at quit() releases its connection", async ({ redisContainer }) => {
    const { queue, admin, pop, blpopClientIds, blockedClientCount } =
      setupBlockingPopTest(redisContainer);
    try {
      const inFlight = pop(3);
      await vi.waitFor(async () => expect(await blockedClientCount()).toBe(1));

      await queue.quit();
      await vi.waitFor(async () => expect(await blpopClientIds()).toHaveLength(0));
      const workerQueueKey = `runqueue:test:${testOptions.keys.workerQueueKey("main")}`;
      await admin.rpush(workerQueueKey, "late-run");

      expect(await inFlight).toBeUndefined();
      expect(await admin.llen(workerQueueKey)).toBe(1);
    } finally {
      await admin.quit();
    }
  });
});
