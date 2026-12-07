import { heteroPostgresTest } from "@internal/testcontainers";
import type { PrismaClient } from "@trigger.dev/database";
import { RunId } from "@trigger.dev/core/v3/isomorphic";
import { describe, expect, it, vi } from "vitest";
import { WorkerRunSubscriptions } from "~/v3/workerRunSubscriptions.server";

// The setup file stubs the socket module; the fence below needs its real code.
vi.unmock("~/v3/handleSocketIo.server");

const payload = (runFriendlyIds: string[]) => ({ version: "1", runFriendlyIds });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("worker run subscriptions", () => {
  // Catches: an in-flight ownership lookup restoring a cancelled subscription.
  it("honors unsubscribe while authorization is pending", async () => {
    const lookup = deferred<string[]>();
    const subscriptions = new WorkerRunSubscriptions(() => lookup.promise);
    const joined = new Set<string>();
    const pending = subscriptions.subscribe(payload(["run_one", "run_two"]), (id) =>
      joined.add(id)
    );

    for (const id of subscriptions.unsubscribe(payload(["run_one"]))) joined.delete(id);
    lookup.resolve(["run_one", "run_two"]);
    await pending;

    expect([...joined]).toEqual(["run_two"]);
  });

  // Catches: an earlier lookup overriding a newer subscription decision or joining after disconnect.
  it("preserves a later resubscription and cancels pending joins on disconnect", async () => {
    const first = deferred<string[]>();
    const second = deferred<string[]>();
    const third = deferred<string[]>();
    const lookups = [first.promise, second.promise, third.promise];
    const subscriptions = new WorkerRunSubscriptions(() => lookups.shift()!);
    const joined: string[] = [];
    const older = subscriptions.subscribe(payload(["run_one"]), (id) => joined.push(id));
    subscriptions.unsubscribe(payload(["run_one"]));
    const newer = subscriptions.subscribe(payload(["run_one"]), (id) => joined.push(id));

    first.resolve(["run_one"]);
    await older;
    expect(joined).toEqual([]);
    second.resolve(["run_one"]);
    await newer;
    expect(joined).toEqual(["run_one"]);

    const disconnected = subscriptions.subscribe(payload(["run_two"]), (id) => joined.push(id));
    subscriptions.clear();
    third.resolve(["run_two"]);
    await disconnected;
    expect(joined).toEqual(["run_one"]);
  });

  // Catches: oversized database queries or dropping valid subscriptions when splitting a large request.
  it("deduplicates and authorizes a large subscription in bounded batches", async () => {
    const ids = Array.from({ length: 1500 }, (_, index) => `run_${index}`);
    const foreign = ids[750];
    const queried: string[] = [];
    const subscriptions = new WorkerRunSubscriptions(async (batch) => {
      expect(batch.length).toBeLessThanOrEqual(512);
      queried.push(...batch);
      return batch.filter((id) => id !== foreign);
    });
    const joined: string[] = [];
    await subscriptions.subscribe(payload([...ids, ...ids]), (id) => joined.push(id));

    expect(queried).toEqual(ids);
    expect(joined).toEqual(ids.filter((id) => id !== foreign));
  });

  // Catches: malformed events reaching authorization, or partial joins after a failed lookup.
  it("rejects malformed payloads and fails closed when authorization fails", async () => {
    let lookups = 0;
    const subscriptions = new WorkerRunSubscriptions(async (batch) => {
      lookups++;
      if (lookups === 2) throw new Error("lookup failed");
      return batch;
    });
    const joined: string[] = [];
    for (const invalid of [null, {}, { version: "1", runFriendlyIds: [1] }]) {
      await expect(subscriptions.subscribe(invalid, (id) => joined.push(id))).rejects.toThrow();
      expect(() => subscriptions.unsubscribe(invalid)).toThrow();
    }
    expect(lookups).toBe(0);

    const ids = Array.from({ length: 600 }, (_, index) => `run_${index}`);
    await expect(subscriptions.subscribe(payload(ids), (id) => joined.push(id))).rejects.toThrow(
      "lookup failed"
    );
    expect(joined).toEqual([]);
  });
});

// Catches: the socket's environment fence reading a writer instead of the replica. Today it asks
// the replica, so a run the replica has not seen yet is left out of the subscription.
heteroPostgresTest(
  "the environment fence reads the replica, so a run it has not seen yet is not subscribed",
  async ({ prisma14: writer, prisma17: replica, uri14, uri17 }) => {
    const scope = { organizationId: "fence_org", projectId: "fence_project" };
    const environmentId = "fence_environment";
    for (const db of [writer, replica]) {
      await db.organization.create({ data: { id: scope.organizationId, title: "f", slug: "f" } });
      await db.project.create({
        data: {
          id: scope.projectId,
          name: "f",
          slug: "f",
          externalRef: "proj_fence",
          organizationId: scope.organizationId,
        },
      });
      await db.runtimeEnvironment.create({
        data: {
          id: environmentId,
          slug: "dev",
          type: "DEVELOPMENT",
          apiKey: "tr_dev_fence",
          pkApiKey: "pk_dev_fence",
          shortcode: "fence",
          ...scope,
        },
      });
    }
    const createRun = (db: PrismaClient, run: { id: string; friendlyId: string }) =>
      db.taskRun.create({
        data: {
          ...run,
          taskIdentifier: "fence-task",
          payload: "{}",
          traceId: run.id,
          spanId: run.id,
          queue: "task/fence-task",
          runtimeEnvironmentId: environmentId,
          environmentType: "DEVELOPMENT",
          engine: "V2",
          ...scope,
        },
      });
    const replicated = RunId.generate();
    const unreplicated = RunId.generate();
    await createRun(writer, replicated);
    await createRun(replica, replicated);
    await createRun(writer, unreplicated);

    // The module's singletons read these when it loads: one writer, one replica, no run-ops split.
    Object.assign(process.env, {
      DATABASE_URL: uri14,
      DIRECT_URL: uri14,
      CONTROL_PLANE_DATABASE_URL: uri14,
      DATABASE_READ_REPLICA_URL: uri17,
      CONTROL_PLANE_DATABASE_READ_REPLICA_URL: uri17,
      TRIGGER_MOLLIFIER_ENABLED: "0",
    });
    for (const name of [
      "RUN_OPS_SPLIT_ENABLED",
      "RUN_OPS_DATABASE_URL",
      "RUN_OPS_LEGACY_DATABASE_URL",
      "RUN_OPS_EXPECT_CONTROL_PLANE_SPLIT",
      "RUN_ENGINE_SNAPSHOT_STORE_REDIS_URL",
      "RUN_ENGINE_WAITPOINT_STORE_REDIS_URL",
    ]) {
      delete process.env[name];
    }
    const { runsInSocketEnvironment } = await import("~/v3/handleSocketIo.server");

    expect(
      await runsInSocketEnvironment(environmentId, [replicated.friendlyId, unreplicated.friendlyId])
    ).toEqual([replicated.friendlyId]);
  },
  60_000
);
