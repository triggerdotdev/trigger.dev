import { afterEach, describe, expect, it, vi } from "vitest";

const H = vi.hoisted(() => ({
  add: vi.fn(),
  warn: vi.fn(),
  // The global flag snapshot; undefined before its first load.
  flags: undefined as Record<string, unknown> | undefined,
}));

vi.mock("@internal/tracing", () => ({
  getMeter: () => ({ createCounter: () => ({ add: H.add }) }),
}));
vi.mock("~/v3/globalFlagsRegistry.server", () => ({
  globalFlagsRegistry: { current: () => H.flags },
}));
vi.mock("~/services/logger.server", () => ({ logger: { warn: H.warn } }));

import { BatchItemNDJSON } from "@trigger.dev/core/v3";
import {
  TRIGGER_CONTEXT_MAX_DEPTH as LIMIT,
  checkBatchContextDepth,
  checkTriggerContextDepth,
  isNestedDeeperThan,
} from "~/runEngine/concerns/triggerContextDepth.server";
import { ServiceValidationError } from "~/v3/services/common.server";
import { nestedArrays, nestedMixed, nestedObjects } from "./utils/contextNesting";

/** `depth` levels whose innermost object throws when its values are read. */
function trapAt(depth: number) {
  const trap = {};
  Object.defineProperty(trap, "x", {
    enumerable: true,
    get() {
      throw new Error("walked too far");
    },
  });
  let value: unknown = trap;
  for (let i = 1; i < depth; i++) value = [value];
  return value;
}

const where = { environmentId: "env_1", organizationId: "org_1", taskId: "my-task" };

function setMode(mode: "off" | "log" | "enforce") {
  H.flags = { triggerContextDepthCheck: mode };
}

afterEach(() => {
  H.flags = undefined;
  vi.clearAllMocks();
});

describe("isNestedDeeperThan", () => {
  // Catches: a depth count that differs from the database's (each array or object is one level),
  // which would either refuse a context that saves today or let through one that fails.
  it.each([
    ["arrays", nestedArrays],
    ["objects", nestedObjects],
    ["mixed arrays and objects", nestedMixed],
    ["arrays around a string", (d: number) => nestedArrays(d, "x")],
    ["arrays around null", (d: number) => nestedArrays(d, null)],
    ["arrays around an empty object", (d: number) => nestedArrays(d - 1, {})],
  ])("counts %s like the database", (_, build) => {
    expect(isNestedDeeperThan(build(LIMIT - 1), LIMIT)).toBe(false);
    expect(isNestedDeeperThan(build(LIMIT), LIMIT)).toBe(false);
    expect(isNestedDeeperThan(build(LIMIT + 1), LIMIT)).toBe(true);
  });

  it("finds a deep branch next to shallow ones", () => {
    const value = { a: 1, b: [1, 2, { c: "x" }], deep: nestedArrays(LIMIT), s: "x" };
    expect(isNestedDeeperThan(value, LIMIT)).toBe(true);
    expect(isNestedDeeperThan({ ...value, deep: nestedArrays(LIMIT - 1) }, LIMIT)).toBe(false);
  });

  // Catches: counting an own "__proto__" key, which the database client drops from what it writes
  // (outside a "$type" object, see below).
  it("skips an own __proto__ key, like the database client", () => {
    const deep = JSON.stringify(nestedArrays(LIMIT));
    expect(isNestedDeeperThan(JSON.parse(`{"__proto__":${deep}}`), LIMIT)).toBe(false);
    expect(isNestedDeeperThan(JSON.parse(`[{"__proto__":${deep}}]`), LIMIT)).toBe(false);
    // The other keys are still counted.
    expect(isNestedDeeperThan(JSON.parse(`{"__proto__":1,"a":${deep}}`), LIMIT)).toBe(true);
  });

  // Catches: a "$type" object counted without the level the database client wraps it in, or with
  // its own "__proto__" key skipped although the client writes that subtree as is. Either lets a
  // context the database refuses past the check.
  it("adds a level for a $type object and counts its subtree as written", () => {
    const parse = (json: string) => JSON.parse(json);
    const deep = (depth: number) => JSON.stringify(nestedArrays(depth));
    expect(isNestedDeeperThan(parse(`{"$type":"x","a":${deep(LIMIT - 2)}}`), LIMIT)).toBe(false);
    expect(isNestedDeeperThan(parse(`{"$type":"x","a":${deep(LIMIT - 1)}}`), LIMIT)).toBe(true);
    expect(isNestedDeeperThan(parse(`{"$type":"x","__proto__":${deep(LIMIT - 2)}}`), LIMIT)).toBe(
      false
    );
    expect(isNestedDeeperThan(parse(`{"$type":"x","__proto__":${deep(LIMIT - 1)}}`), LIMIT)).toBe(
      true
    );
    expect(isNestedDeeperThan(parse(`{"a":{"$type":1,"__proto__":${deep(130)}}}`), LIMIT)).toBe(
      true
    );
    // Inside it, a nested "$type" means nothing.
    expect(
      isNestedDeeperThan(parse(`{"$type":"x","a":{"$type":"y","b":${deep(LIMIT - 3)}}}`), LIMIT)
    ).toBe(false);
    // A falsy "$type" is an ordinary key.
    for (const type of [`""`, "0", "false", "null"]) {
      expect(isNestedDeeperThan(parse(`{"$type":${type},"__proto__":${deep(130)}}`), LIMIT)).toBe(
        false
      );
    }
    // A "$type" object at the limit is one level past it once wrapped.
    expect(isNestedDeeperThan(nestedArrays(LIMIT - 1, { $type: "x" }), LIMIT)).toBe(true);
    expect(isNestedDeeperThan(nestedArrays(LIMIT - 2, { $type: "x" }), LIMIT)).toBe(false);
  });

  // Catches: the stack overflow the serializer hits on a deep subtree it then drops answered 500,
  // because the walk that blames the context skipped that subtree.
  it("asParsed: counts every level as parsed, with no key or object special", () => {
    const deep = (depth: number) => JSON.stringify(nestedArrays(depth));
    const cases: Array<[string, boolean, boolean]> = [
      // [json, deeper, deeper asParsed]
      [`{"__proto__":${deep(LIMIT - 1)}}`, false, false],
      [`{"__proto__":${deep(LIMIT)}}`, false, true],
      [`{"__proto__":{"__proto__":${deep(LIMIT - 1)}}}`, false, true],
      [`{"$type":"x","a":${deep(LIMIT - 1)}}`, true, false],
      [deep(LIMIT), false, false],
      [deep(LIMIT + 1), true, true],
    ];
    for (const [json, deeper, deeperAsParsed] of cases) {
      const label = json.slice(0, 40);
      expect(isNestedDeeperThan(JSON.parse(json), LIMIT), label).toBe(deeper);
      expect(isNestedDeeperThan(JSON.parse(json), LIMIT, { asParsed: true }), label).toBe(
        deeperAsParsed
      );
    }
    expect(isNestedDeeperThan(trapAt(LIMIT + 1), LIMIT, { asParsed: true })).toBe(true);
  });

  it("treats primitives as no depth", () => {
    for (const value of ["x", 0, true, null, undefined]) {
      expect(isNestedDeeperThan(value, LIMIT)).toBe(false);
    }
  });

  // Catches: a walk that keeps going past the limit, which would cost time on a deep 3 MB body.
  it("stops as soon as it passes the limit", () => {
    expect(isNestedDeeperThan(trapAt(LIMIT + 1), LIMIT)).toBe(true);
    expect(() => isNestedDeeperThan(trapAt(LIMIT), LIMIT)).toThrow("walked too far");
  });
});

describe("checkTriggerContextDepth", () => {
  const tooDeep = nestedArrays(LIMIT + 1);

  it("off: never reads the context", () => {
    setMode("off");
    expect(() => checkTriggerContextDepth(trapAt(1), where)).not.toThrow();
    expect(() => checkBatchContextDepth([{ context: trapAt(1) }], where)).not.toThrow();
    expect(H.warn).not.toHaveBeenCalled();
    expect(H.add).not.toHaveBeenCalled();
  });

  // Catches: log mode refusing a request. It only records what enforce would refuse.
  it("log: records a would-reject without the context, and lets it through", () => {
    setMode("log");
    expect(() => checkTriggerContextDepth(tooDeep, where)).not.toThrow();
    expect(H.add).toHaveBeenCalledWith(1, { mode: "log", source: "trigger" });
    expect(H.warn).toHaveBeenCalledOnce();
    const fields = H.warn.mock.calls[0][1];
    expect(fields).toEqual({ ...where, source: "trigger", mode: "log", limit: LIMIT });
  });

  // Catches: an unset flag (or a snapshot not loaded yet) defaulting to anything but log.
  it.each([
    ["the flag is unset", {}],
    ["the snapshot hasn't loaded", undefined],
  ])("logs when %s", (_, flags) => {
    H.flags = flags;
    expect(() => checkTriggerContextDepth(tooDeep, where)).not.toThrow();
    expect(() => checkBatchContextDepth([{ context: tooDeep }], where)).not.toThrow();
    expect(H.add).toHaveBeenCalledWith(1, { mode: "log", source: "trigger" });
    expect(H.add).toHaveBeenCalledWith(1, { mode: "log", source: "batch" });
  });

  it("enforce: answers 400", () => {
    setMode("enforce");
    expect(() => checkTriggerContextDepth(tooDeep, where)).toThrow(ServiceValidationError);
    expect(() => checkTriggerContextDepth(tooDeep, where)).toThrow("Context is too deeply nested");
    expect(H.add).toHaveBeenCalledWith(1, { mode: "enforce", source: "trigger" });
  });

  it.each(["off", "log", "enforce"] as const)("%s: accepts a context at the limit", (mode) => {
    setMode(mode);
    expect(() => checkTriggerContextDepth(nestedArrays(LIMIT), where)).not.toThrow();
    expect(() => checkTriggerContextDepth(undefined, where)).not.toThrow();
    expect(H.warn).not.toHaveBeenCalled();
  });
});

describe("checkBatchContextDepth", () => {
  const items = [{ context: { a: 1 } }, {}, { context: nestedObjects(LIMIT + 1) }, { context: 1 }];

  it("log: records the first item over the limit once", () => {
    setMode("log");
    expect(() => checkBatchContextDepth(items, where)).not.toThrow();
    expect(H.add).toHaveBeenCalledOnce();
    expect(H.warn.mock.calls[0][1]).toMatchObject({ source: "batch", itemIndex: 2 });
  });

  it("enforce: names the item", () => {
    setMode("enforce");
    expect(() => checkBatchContextDepth(items, where)).toThrow(
      "Item 2: context is too deeply nested"
    );
    expect(() =>
      checkBatchContextDepth([{ context: nestedArrays(LIMIT) }, {}], where)
    ).not.toThrow();
  });
});

describe("checkBatchContextDepth, items that can resolve to an existing run", () => {
  // Catches: enforce refusing a batch whose deep item has an idempotency key or debounce that
  // returns an existing run today.
  it("skips items with an idempotency key or a debounce, and checks the rest", () => {
    setMode("enforce");
    const deep = nestedArrays(LIMIT + 1);
    const keyed = [
      { context: deep, options: { idempotencyKey: "k" } },
      { context: deep, options: { debounce: { key: "d", delay: "1m" } } },
    ];
    expect(() => checkBatchContextDepth(keyed, where)).not.toThrow();
    expect(H.add).not.toHaveBeenCalled();
    expect(() =>
      checkBatchContextDepth([...keyed, { context: deep, options: { idempotencyKey: "" } }], where)
    ).toThrow("Item 2: context is too deeply nested");
  });
});

describe("streamed batch items", () => {
  // A streamed item has no context field, so a context sent there never reaches the database.
  it("drop a context of any depth", () => {
    const item = BatchItemNDJSON.parse({ index: 0, task: "t", context: nestedArrays(10_000) });
    expect(item).not.toHaveProperty("context");
  });
});
