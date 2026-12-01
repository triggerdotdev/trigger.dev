import { afterEach, describe, expect, it, vi } from "vitest";

const log = vi.hoisted(() => ({ error: vi.fn(), warn: vi.fn() }));
vi.mock("~/services/logger.server", () => ({ logger: log }));

import { logRepeated } from "~/v3/buffer/bufferLog.server";

afterEach(() => vi.useRealTimers());

describe("logRepeated", () => {
  // Catches: a store outage logging one error per consumer tick (4 a second) and per ingest batch,
  // or the collapsed lines losing how many failures they stand for.
  it("logs a message once per 30s and says how many it skipped", () => {
    vi.useFakeTimers();
    for (let i = 0; i < 5; i++) logRepeated("error", "Store down", { i });
    logRepeated("warn", "Other", {});
    expect(log.error.mock.calls).toEqual([["Store down", { i: 0 }]]);
    expect(log.warn).toHaveBeenCalledOnce();

    vi.advanceTimersByTime(30_000);
    logRepeated("error", "Store down", { i: 5 });
    logRepeated("error", "Store down", { i: 6 });
    expect(log.error.mock.calls[1]).toEqual(["Store down", { i: 5, skipped: 4 }]);
    expect(log.error).toHaveBeenCalledTimes(2);
  });
});
