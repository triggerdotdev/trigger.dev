import { expect, test } from "vitest";
import { ReplyError } from "ioredis";
import { Registry } from "prom-client";
import {
  createActiveRunStoreMetrics,
  createSnapshotStoreMetrics,
} from "./snapshotStoreMetrics.server";
import {
  createSnapshotConnection,
  isWriteCheckRefusal,
  snapshotClusterOptions,
  WRITE_CHECK_EVICTION_POLICY_MESSAGE,
  WRITE_CHECK_PROTOCOL_MESSAGE,
} from "./snapshotStoreConnection.server";

test("snapshot metrics ignore raw organization IDs; the endpoint creates no eager connection", async () => {
  const register = new Registry();
  const metrics = createSnapshotStoreMetrics(register);
  metrics.store.recordAppend("written", "terminal", "private-organization-id");
  metrics.decorator.recordWrite("written");
  const exposition = await register.metrics();
  expect(exposition).not.toContain("private-organization-id");
  expect(exposition).toContain('snapshot_store_write_total{outcome="written"} 1');

  const options = snapshotClusterOptions("rediss://snapshot.example:6379");
  expect(options.failFast).toBe(true);
  expect(options.clusterOptions).toMatchObject({ lazyConnect: true, scaleReads: "master" });
  expect(options.redisOptions.tls).toEqual({ servername: "snapshot.example" });
  expect(options.spreadStartupNodes).toBe(true);
  const plainOptions = snapshotClusterOptions("redis://127.0.0.1:1");
  expect(plainOptions.clusterOptions).toEqual({
    lazyConnect: true,
    scaleReads: "master",
    slotsRefreshInterval: 5_000,
  });
  expect(plainOptions.redisOptions.tls).toBeUndefined();
  expect(options.redisOptions.commandTimeout).toBe(1000);
  const connection = createSnapshotConnection("redis://127.0.0.1:1");
  connection.getStore(); // Registers local Lua commands only.
  expect(connection.getClient().status).toBe("wait");
  await connection.close(); // No connection attempt needed to close an unused lazy client.
});

// Catches: a refusal counted under another label, a label holding anything but the refusal, or a
// series exposed before any refusal.
test("the in-memory run store's refused writes are counted by refusal only", async () => {
  const register = new Registry();
  const metrics = createActiveRunStoreMetrics(register);
  expect(await register.metrics()).not.toContain("active_run_store_write_refused_total{");
  metrics.recordWriteRefused("deadline");
  metrics.recordWriteRefused("unavailable");
  metrics.recordWriteRefused("unavailable");
  metrics.recordWriteRefused("misconfigured");
  const series = (await register.metrics())
    .split("\n")
    .filter((line) => line.startsWith("active_run_store_write_refused_total"));
  expect(series.sort()).toEqual([
    'active_run_store_write_refused_total{refusal="deadline"} 1',
    'active_run_store_write_refused_total{refusal="misconfigured"} 1',
    'active_run_store_write_refused_total{refusal="unavailable"} 2',
  ]);
});

// Catches: a write check that got no answer (a timeout, a refused or closed connection, a node that
// is loading, busy, failing over or moving slots) counted as a store that refuses writes, which
// would send an outage to Sentry, or an answer that refuses writes counted as no answer.
test("isWriteCheckRefusal tells an answer that refuses writes from no answer", () => {
  expect(WRITE_CHECK_EVICTION_POLICY_MESSAGE).toBe(
    "Snapshot writes require noeviction on every primary"
  );
  expect(WRITE_CHECK_PROTOCOL_MESSAGE).toBe("Snapshot cluster protocol is incompatible");
  for (const refusal of [
    new Error(WRITE_CHECK_EVICTION_POLICY_MESSAGE),
    new Error(WRITE_CHECK_PROTOCOL_MESSAGE),
    new ReplyError("NOPERM this user has no permissions to run the 'info' command"),
  ]) {
    expect(isWriteCheckRefusal(refusal), refusal.message).toBe(true);
  }
  const connectionRefused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), {
    code: "ECONNREFUSED",
  });
  for (const noAnswer of [
    ...["LOADING", "BUSY", "READONLY", "TRYAGAIN", "CLUSTERDOWN", "MASTERDOWN", "MOVED", "ASK"].map(
      (prefix) => new ReplyError(`${prefix} the node cannot answer yet`)
    ),
    new Error("Command timed out"),
    new Error("Connection is closed."),
    connectionRefused,
    new Error("Snapshot cluster connection timed out"),
    new Error("Snapshot cluster connection ended"),
    new Error("Snapshot cluster has no primary nodes"),
  ]) {
    expect(isWriteCheckRefusal(noAnswer), noAnswer.message).toBe(false);
  }
  expect(isWriteCheckRefusal(WRITE_CHECK_EVICTION_POLICY_MESSAGE)).toBe(false);
  expect(isWriteCheckRefusal(undefined)).toBe(false);
});
