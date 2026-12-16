import { describe, expect, it, vi } from "vitest";

vi.mock("~/env.server", () => ({ env: {} }));
vi.mock("~/redis.server", () => ({ createRedisClient: () => ({}) }));
vi.mock("~/services/logger.server", () => ({
  logger: { debug: vi.fn(), error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));

const { claimStaffSessionEnd } = await import("~/services/staffSessionEnd.server");

/** SET NX EX semantics, with every call answered on a later tick like a real round trip. */
function fakeRedis() {
  const keys = new Map<string, number>();
  return {
    keys,
    set: vi.fn(async (key: string, _value: string, _ex: "EX", seconds: number, _nx: "NX") => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      if (keys.has(key)) return null;
      keys.set(key, seconds);
      return "OK";
    }),
  };
}

describe("ending a lapsed staff session once", () => {
  /** Catches: several requests after a revoke each writing a STOP row and a customer audit event. */
  it("lets one of many concurrent requests record the end", async () => {
    const redis = fakeRedis();
    const claims = await Promise.all(
      Array.from({ length: 5 }, () => claimStaffSessionEnd("user_1", "grant_1", redis))
    );
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(redis.keys).toEqual(new Map([["staff-session-ended:user_1:grant_1", 60]]));
    // Another grant's session ends on its own.
    expect(await claimStaffSessionEnd("user_1", "grant_2", redis)).toBe(true);
  });

  /** Catches: a Redis outage losing the audit of a session end. */
  it("records the end anyway when Redis fails or is slow", async () => {
    const failing = { set: async () => Promise.reject(new Error("down")) };
    expect(await claimStaffSessionEnd("user_1", "grant_1", failing)).toBe(true);
    const hanging = { set: () => new Promise<never>(() => {}) };
    expect(await claimStaffSessionEnd("user_1", "grant_1", hanging)).toBe(true);
  });
});
