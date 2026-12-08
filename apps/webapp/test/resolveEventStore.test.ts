// The store saved on a new run (and the configured store the logs page uses) is the effective one:
// with the reroute on, the legacy "clickhouse" value never comes out of resolution.
import { describe, expect, it } from "vitest";
import { resolveEventStore } from "~/v3/eventRepository/resolveEventStore.server";

describe("resolveEventStore", () => {
  it("stores clickhouse_v2 for a child of a run stored as clickhouse", () => {
    expect(
      resolveEventStore({
        parentStore: "clickhouse",
        defaultStore: "clickhouse_v2",
        v1RerouteEnabled: true,
      })
    ).toBe("clickhouse_v2");
  });

  it("stores clickhouse_v2 when the env default says clickhouse", () => {
    expect(resolveEventStore({ defaultStore: "clickhouse", v1RerouteEnabled: true })).toBe(
      "clickhouse_v2"
    );
  });

  it("keeps clickhouse when the reroute is off", () => {
    expect(
      resolveEventStore({
        parentStore: "clickhouse",
        defaultStore: "clickhouse_v2",
        v1RerouteEnabled: false,
      })
    ).toBe("clickhouse");
    expect(resolveEventStore({ defaultStore: "clickhouse", v1RerouteEnabled: false })).toBe(
      "clickhouse"
    );
  });
});
