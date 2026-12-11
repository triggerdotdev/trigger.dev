import { beforeEach, describe, expect, it, vi } from "vitest";

const H = vi.hoisted(() => ({
  env: { BUFFERED_TASKS_ROLE: "all", BUFFERED_TASKS_ENABLED: "1" } as Record<string, string>,
  global: undefined as undefined | Record<string, unknown>,
}));

vi.mock("~/env.server", () => ({ env: H.env }));
vi.mock("~/v3/globalFlagsRegistry.server", () => ({
  globalFlagsRegistry: { current: () => H.global },
}));

import { bufferedTasksEnabled } from "~/v3/buffer/bufferedTasksFlag.server";
import { bufferedTasksOff } from "~/v3/buffer/bufferedTasksOff.server";

describe("bufferedTasksOff", () => {
  beforeEach(() => {
    H.global = undefined;
  });

  // Catches: a self-hosted instance with BUFFERED_TASKS_ENABLED=0 still accepting items that no consumer will run.
  it("refuses every org on a single-process instance with the env flag off", () => {
    Object.assign(H.env, { BUFFERED_TASKS_ROLE: "all", BUFFERED_TASKS_ENABLED: "0" });
    H.global = { bufferedTasks: true };
    expect(bufferedTasksOff()).toBe(true);
    expect(bufferedTasksEnabled({ bufferedTasks: true })).toBe(false);
  });

  it("uses the org flag on a single-process instance with the env flag on", () => {
    Object.assign(H.env, { BUFFERED_TASKS_ROLE: "all", BUFFERED_TASKS_ENABLED: "1" });
    expect(bufferedTasksOff()).toBe(false);
    expect(bufferedTasksEnabled({ bufferedTasks: false })).toBe(false);
    expect(bufferedTasksEnabled({})).toBe(true);
  });

  // Catches: split roles losing per-org enablement when the env default is off.
  it.each(["api", "ingest", "consumer"])("keeps per-org flags for role %s", (role) => {
    Object.assign(H.env, { BUFFERED_TASKS_ROLE: role, BUFFERED_TASKS_ENABLED: "0" });
    expect(bufferedTasksOff()).toBe(false);
    expect(bufferedTasksEnabled({ bufferedTasks: true })).toBe(true);
    expect(bufferedTasksEnabled({})).toBe(false);
    H.global = { bufferedTasks: true };
    expect(bufferedTasksEnabled({})).toBe(true);
  });
});
