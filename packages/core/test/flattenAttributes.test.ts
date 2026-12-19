import { flattenAttributes, unflattenAttributes } from "../src/v3/utils/flattenAttributes.js";

describe("flattenAttributes", () => {
  it("handles number keys correctly", () => {
    expect(flattenAttributes({ bar: { "25": "foo" } })).toEqual({ "bar.25": "foo" });
    expect(unflattenAttributes({ "bar.25": "foo" })).toEqual({ bar: { "25": "foo" } });
    expect(flattenAttributes({ bar: ["foo", "baz"] })).toEqual({
      "bar.[0]": "foo",
      "bar.[1]": "baz",
    });
    expect(unflattenAttributes({ "bar.[0]": "foo", "bar.[1]": "baz" })).toEqual({
      bar: ["foo", "baz"],
    });
    expect(flattenAttributes({ bar: { 25: "foo" } })).toEqual({ "bar.25": "foo" });
    expect(unflattenAttributes({ "bar.25": "foo" })).toEqual({ bar: { 25: "foo" } });
  });

  it("handles null correctly", () => {
    expect(flattenAttributes(null)).toEqual({ "": "$@null((" });
    expect(unflattenAttributes({ "": "$@null((" })).toEqual(null);

    expect(flattenAttributes(null, "$output")).toEqual({ $output: "$@null((" });
    expect(flattenAttributes({ foo: null })).toEqual({ foo: "$@null((" });
    expect(unflattenAttributes({ foo: "$@null((" })).toEqual({ foo: null });

    expect(flattenAttributes({ foo: [null] })).toEqual({ "foo.[0]": "$@null((" });
    expect(unflattenAttributes({ "foo.[0]": "$@null((" })).toEqual({ foo: [null] });

    expect(flattenAttributes([null])).toEqual({ "[0]": "$@null((" });
    expect(unflattenAttributes({ "[0]": "$@null((" })).toEqual([null]);
  });

  it("flattens string attributes correctly", () => {
    const result = flattenAttributes("testString");
    expect(result).toEqual({ "": "testString" });
    expect(unflattenAttributes(result)).toEqual("testString");
  });

  it("flattens number attributes correctly", () => {
    const result = flattenAttributes(12345);
    expect(result).toEqual({ "": 12345 });
    expect(unflattenAttributes(result)).toEqual(12345);
  });

  it("flattens boolean attributes correctly", () => {
    const result = flattenAttributes(true);
    expect(result).toEqual({ "": true });
    expect(unflattenAttributes(result)).toEqual(true);
  });

  it("flattens boolean attributes correctly", () => {
    const result = flattenAttributes(true, "$output");
    expect(result).toEqual({ $output: true });
    expect(unflattenAttributes(result)).toEqual({ $output: true });
  });

  it("flattens array attributes correctly", () => {
    const input = [1, 2, 3];
    const result = flattenAttributes(input);
    expect(result).toEqual({ "[0]": 1, "[1]": 2, "[2]": 3 });
    expect(unflattenAttributes(result)).toEqual(input);
  });

  it("flattens properties that are undefined correctly", () => {
    const result = flattenAttributes({ foo: undefined, bar: "baz" });
    expect(result).toEqual({ bar: "baz" });
  });

  it("flattens complex objects correctly", () => {
    const obj = {
      level1: {
        level2: {
          value: "test",
        },
        array: [1, 2, 3],
      },
    };
    const expected = {
      "level1.level2.value": "test",
      "level1.array.[0]": 1,
      "level1.array.[1]": 2,
      "level1.array.[2]": 3,
    };
    expect(flattenAttributes(obj)).toEqual(expected);
  });

  it("applies prefixes correctly", () => {
    const obj = { key: "value" };
    const expected = { "prefix.key": "value" };
    expect(flattenAttributes(obj, "prefix")).toEqual(expected);
  });

  it("handles arrays of objects correctly", () => {
    const obj = {
      array: [{ key: "value" }, { key: "value" }, { key: "value" }],
    };
    const expected = {
      "array.[0].key": "value",
      "array.[1].key": "value",
      "array.[2].key": "value",
    };
    expect(flattenAttributes(obj)).toEqual(expected);
  });

  it("handles arrays of objects correctly with prefixing correctly", () => {
    const obj = {
      array: [{ key: "value" }, { key: "value" }, { key: "value" }],
    };
    const expected = {
      "prefix.array.[0].key": "value",
      "prefix.array.[1].key": "value",
      "prefix.array.[2].key": "value",
    };
    expect(flattenAttributes(obj, "prefix")).toEqual(expected);
  });

  it("handles objects of objects correctly", () => {
    const obj = {
      level1: {
        level2: {
          key: "value",
        },
      },
    };
    const expected = { "level1.level2.key": "value" };
    expect(flattenAttributes(obj)).toEqual(expected);
  });

  it("handles objects of objects correctly with prefixing", () => {
    const obj = {
      level1: {
        level2: {
          key: "value",
        },
      },
    };
    const expected = { "prefix.level1.level2.key": "value" };
    expect(flattenAttributes(obj, "prefix")).toEqual(expected);
  });

  it("handles retry.byStatus correctly", () => {
    const obj = {
      "500": {
        strategy: "backoff",
        maxAttempts: 2,
        factor: 2,
        minTimeoutInMs: 1_000,
        maxTimeoutInMs: 30_000,
        randomize: false,
      },
    };

    const expected = {
      "retry.byStatus.500.strategy": "backoff",
      "retry.byStatus.500.maxAttempts": 2,
      "retry.byStatus.500.factor": 2,
      "retry.byStatus.500.minTimeoutInMs": 1_000,
      "retry.byStatus.500.maxTimeoutInMs": 30_000,
      "retry.byStatus.500.randomize": false,
    };

    expect(flattenAttributes(obj, "retry.byStatus")).toEqual(expected);
  });

  it("handles circular references correctly", () => {
    const user = { name: "Alice" };
    // @ts-expect-error
    user["blogPosts"] = [{ title: "Post 1", author: user }]; // Circular reference

    const result = flattenAttributes(user);
    expect(result).toEqual({
      name: "Alice",
      "blogPosts.[0].title": "Post 1",
      "blogPosts.[0].author": "$@circular((",
    });
  });

  it("handles nested circular references correctly", () => {
    const user = { name: "Bob" };
    // @ts-expect-error
    user["friends"] = [user]; // Circular reference

    const result = flattenAttributes(user);
    expect(result).toEqual({
      name: "Bob",
      "friends.[0]": "$@circular((",
    });
  });

  it("flattens a shared object under every prefix instead of treating it as circular", () => {
    const account = { id: "acct_A" };

    const result = flattenAttributes({ billing: account, shipping: account });

    expect(result).toEqual({
      "billing.id": "acct_A",
      "shipping.id": "acct_A",
    });
    expect(unflattenAttributes(result)).toEqual({
      billing: { id: "acct_A" },
      shipping: { id: "acct_A" },
    });
  });

  it("flattens shared objects in arrays and diamonds, but still marks true cycles", () => {
    const shared = { x: 1 };
    expect(flattenAttributes({ a: [shared], b: [shared, shared] })).toEqual({
      "a.[0].x": 1,
      "b.[0].x": 1,
      "b.[1].x": 1,
    });

    const leaf = { v: 9 };
    const mid = { leaf };
    expect(flattenAttributes({ p: mid, q: { mid } })).toEqual({
      "p.leaf.v": 9,
      "q.mid.leaf.v": 9,
    });

    const node: Record<string, unknown> = { id: 1 };
    node["parent"] = node;
    expect(flattenAttributes({ left: node, right: node })).toEqual({
      "left.id": 1,
      "left.parent": "$@circular((",
      "right.id": 1,
      "right.parent": "$@circular((",
    });
  });

  it("bounds traversal of repeatedly aliased empty branches", () => {
    let shared: Record<string, unknown> = {};
    for (let i = 0; i < 30; i++) {
      shared = { a: shared, b: shared };
    }

    const start = Date.now();
    expect(flattenAttributes({ shared })).toEqual({});
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it("does not let many distinct empty objects hide later nested fields", () => {
    const checks = Array.from({ length: 20_000 }, () => ({}));
    expect(
      flattenAttributes(
        { checks, status: "failed", summary: { code: "MISSING_ID" } },
        undefined,
        1024
      )
    ).toEqual({ status: "failed", "summary.code": "MISSING_ID" });
  });

  it("does not charge first shallow expansions for earlier depth-rejected visits", () => {
    const checks = Array.from({ length: 16_384 }, () => ({}));
    expect(
      flattenAttributes({ deep: { checks }, checks, status: "failed" }, undefined, 1024, 1)
    ).toEqual({ status: "failed" });

    // Repeated aliases of a container holding many depth-rejected objects
    // stay bounded and still keep later fields.
    const many = Array.from({ length: 20_000 }, () => ({}));
    const root: Record<string, unknown> = {};
    for (let i = 0; i < 50; i++) {
      root[`k${i}`] = { checks: many };
    }
    root["status"] = "failed";
    const start = Date.now();
    expect(flattenAttributes(root, undefined, 1024, 1)).toEqual({ status: "failed" });
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it("keeps later primitive fields when the traversal budget is exhausted", () => {
    const empty = {};
    const arr = Array.from({ length: 100_002 }, () => empty);
    expect(flattenAttributes({ arr, status: "failed" })).toEqual({ status: "failed" });
  });

  it("charges repeated container work, not only container entries", () => {
    // Each repeated container below holds 100k undefined-valued entries
    // that emit nothing; re-expanding it must count against the traversal
    // budget instead of redoing 100k iterations per alias.
    const values = Array(100_000).fill(undefined);
    const sharedArray = { values };
    let start = Date.now();
    expect(
      flattenAttributes({ refs: Array(1000).fill(sharedArray), status: "failed" }, undefined, 1024)
    ).toEqual({ status: "failed" });
    expect(Date.now() - start).toBeLessThan(1000);

    const big: Record<string, unknown> = {};
    for (let i = 0; i < 100_000; i++) {
      big[`k${i}`] = undefined;
    }
    start = Date.now();
    expect(
      flattenAttributes({ refs: Array(1000).fill({ big }), status: "failed" }, undefined, 1024)
    ).toEqual({ status: "failed" });
    expect(Date.now() - start).toBeLessThan(1000);

    const map = new Map<string, unknown>();
    for (let i = 0; i < 100_000; i++) {
      map.set(`k${i}`, undefined);
    }
    start = Date.now();
    expect(
      flattenAttributes({ refs: Array(1000).fill({ map }), status: "failed" }, undefined, 1024)
    ).toEqual({ status: "failed" });
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it("does not scan the holes of a sparse array", () => {
    const records: unknown[] = [];
    records[20_000_000] = "x";
    const start = Date.now();
    expect(flattenAttributes({ records, status: "failed" })).toEqual({
      "records.[20000000]": "x",
      status: "failed",
    });
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it("stops scanning a dense array once the attribute cap is filled", () => {
    const values = Array.from({ length: 100_000 }, (_, i) => i);
    const start = Date.now();
    const result = flattenAttributes({ values, status: "failed" }, undefined, 1024);
    expect(Object.keys(result)).toHaveLength(1024);
    expect(result["values.[1023]"]).toBe(1023);
    expect(Date.now() - start).toBeLessThan(1000);

    // A sparse array under a cap still reaches populated indices beyond
    // the bounded front scan, and later fields are preserved.
    const records: unknown[] = [];
    records[20_000_000] = "x";
    expect(flattenAttributes({ records, status: "failed" }, undefined, 1024)).toEqual({
      "records.[20000000]": "x",
      status: "failed",
    });
  });

  it("preserves own non-enumerable indices in nested arrays", () => {
    const values: unknown[] = [1, 2, 3];
    Object.defineProperty(values, "1", { value: 2, enumerable: false });
    expect(flattenAttributes({ values })).toEqual({
      "values.[0]": 1,
      "values.[1]": 2,
      "values.[2]": 3,
    });
    // Also when a cap forces the bounded numeric walk.
    expect(flattenAttributes({ values }, undefined, 2)).toEqual({
      "values.[0]": 1,
      "values.[1]": 2,
    });
  });

  it("charges re-expansions for named properties scanned on an array", () => {
    const values: unknown[] = [];
    for (let i = 0; i < 100_000; i++) {
      (values as Record<string, unknown>)[`k${i}`] = undefined;
    }
    const shared = { values };
    const start = Date.now();
    expect(
      flattenAttributes({ refs: Array(1000).fill(shared), status: "failed" }, undefined, 1024)
    ).toEqual({ status: "failed" });
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it("emits every copy of a shared sparse array under a cap", () => {
    // The numeric probe walks all 1,800 slots to find the one value; a
    // re-expansion must be charged for the populated keys, not the
    // holes, or later copies are dropped long before the cap.
    const sparse: unknown[] = [];
    sparse[1799] = "x";
    const result = flattenAttributes(
      { refs: Array(11).fill({ sparse }) },
      undefined,
      1024
    );
    expect(Object.keys(result)).toHaveLength(11);
    expect(result["refs.[10].sparse.[1799]"]).toBe("x");
  });

  it("does not replay hole probes for a shared all-hole array", () => {
    // After the first probe falls back to key enumeration, repeats go
    // straight to enumeration instead of probing 2,048 holes each time
    // for a one-unit charge.
    const values: unknown[] = new Array(50_000_000);
    const start = Date.now();
    expect(
      flattenAttributes(
        { refs: Array(9000).fill({ values }), status: "failed" },
        undefined,
        1024
      )
    ).toEqual({ status: "failed" });
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it("marks a self-containing array circular at the reference", () => {
    const self: unknown[] = [1];
    self.push(self);
    expect(flattenAttributes({ x: self })).toEqual({
      "x.[0]": 1,
      "x.[1]": "$@circular((",
    });

    // A shared, non-cyclic array still expands under both prefixes.
    const shared = [1, 2];
    expect(flattenAttributes({ p: shared, q: shared })).toEqual({
      "p.[0]": 1,
      "p.[1]": 2,
      "q.[0]": 1,
      "q.[1]": 2,
    });
  });

  it("still marks cycles after the traversal budget is exhausted", () => {
    const empty = {};
    const node: { self?: unknown } = {};
    node.self = node;
    expect(flattenAttributes({ arr: Array(100_002).fill(empty), node })).toEqual({
      "node.self": "$@circular((",
    });
  });

  it("emits fields on the first shallow expansion after depth-rejected visits", () => {
    const checks = Array.from({ length: 16_384 }, (_, i) => ({ id: i }));
    const result = flattenAttributes(
      { deep: { checks }, checks, status: "failed" },
      undefined,
      20_000,
      1
    );
    expect(result["status"]).toBe("failed");
    expect(result["checks.[16383].id"]).toBe(16_383);
    expect(Object.keys(result)).toHaveLength(16_385);
  });

  it("marks self-referencing Maps and Sets as circular", () => {
    const map = new Map<string, unknown>();
    map.set("self", map);
    map.set("x", 1);
    expect(flattenAttributes({ map })).toEqual({
      "map.self": "$@circular((",
      "map.x": 1,
    });

    const set = new Set<unknown>();
    set.add(set);
    set.add(1);
    expect(flattenAttributes({ set })).toEqual({
      "set.[0]": "$@circular((",
      "set.[1]": 1,
    });
  });

  it("respects maxAttributeCount limit", () => {
    const obj = {
      a: 1,
      b: 2,
      c: 3,
      d: 4,
      e: 5,
    };

    const result = flattenAttributes(obj, undefined, 3);
    expect(Object.keys(result)).toHaveLength(3);
    expect(result).toEqual({
      a: 1,
      b: 2,
      c: 3,
    });
  });

  it("respects maxAttributeCount limit with nested objects", () => {
    const obj = {
      level1: {
        a: 1,
        b: 2,
        c: 3,
      },
      level2: {
        d: 4,
        e: 5,
      },
    };

    const result = flattenAttributes(obj, undefined, 2);
    expect(Object.keys(result)).toHaveLength(2);
    expect(result).toEqual({
      "level1.a": 1,
      "level1.b": 2,
    });
  });

  it("respects maxAttributeCount limit with arrays", () => {
    const obj = {
      array: [1, 2, 3, 4, 5],
    };

    const result = flattenAttributes(obj, undefined, 3);
    expect(Object.keys(result)).toHaveLength(3);
    expect(result).toEqual({
      "array.[0]": 1,
      "array.[1]": 2,
      "array.[2]": 3,
    });
  });

  it("works normally when maxAttributeCount is undefined", () => {
    const obj = {
      a: 1,
      b: 2,
      c: 3,
    };

    const result = flattenAttributes(obj);
    expect(Object.keys(result)).toHaveLength(3);
    expect(result).toEqual({
      a: 1,
      b: 2,
      c: 3,
    });
  });

  it("handles maxAttributeCount of 0", () => {
    const obj = {
      a: 1,
      b: 2,
    };

    const result = flattenAttributes(obj, undefined, 0);
    expect(Object.keys(result)).toHaveLength(0);
    expect(result).toEqual({});
  });

  it("handles maxAttributeCount with primitive values", () => {
    const result1 = flattenAttributes("test", undefined, 1);
    expect(result1).toEqual({ "": "test" });

    const result2 = flattenAttributes("test", undefined, 0);
    expect(result2).toEqual({});
  });

  it("handles Error objects correctly", () => {
    const error = new Error("Test error message");
    error.stack = "Error: Test error message\n    at test.js:1:1";

    const result = flattenAttributes({ error });
    expect(result).toEqual({
      "error.name": "Error",
      "error.message": "Test error message",
      "error.stack": "Error: Test error message\n    at test.js:1:1",
    });
  });

  it("handles Error objects as top-level values", () => {
    const error = new Error("Top level error");
    const result = flattenAttributes(error);
    expect(result["error.name"]).toBe("Error");
    expect(result["error.message"]).toBe("Top level error");
    // Stack trace is also included when present
    expect(result["error.stack"]).toBeDefined();
  });

  it("handles function values correctly", () => {
    function namedFunction() {}
    const anonymousFunction = function () {};
    const arrowFunction = () => {};

    const result = flattenAttributes({
      named: namedFunction,
      anonymous: anonymousFunction,
      arrow: arrowFunction,
    });

    expect(result.named).toBe("[Function: namedFunction]");
    // Note: function expressions with variable names retain their names
    expect(result.anonymous).toBe("[Function: anonymousFunction]");
    // Arrow functions also get their variable names in modern JS
    expect(result.arrow).toBe("[Function: arrowFunction]");
  });

  it("handles mixed problematic types", () => {
    const complexObj = {
      error: new Error("Mixed error"),
      func: function testFunc() {},
      date: new Date("2023-01-01"),
      normal: "string",
      number: 42,
    };

    const result = flattenAttributes(complexObj);

    expect(result["error.name"]).toBe("Error");
    expect(result["error.message"]).toBe("Mixed error");
    expect(result["func"]).toBe("[Function: testFunc]");
    expect(result["date"]).toBe("2023-01-01T00:00:00.000Z");
    expect(result["normal"]).toBe("string");
    expect(result["number"]).toBe(42);
  });

  it("handles bigint and symbol types", () => {
    const obj = {
      bigNumber: BigInt(123456789),
      sym: Symbol("test"),
    };

    const result = flattenAttributes(obj);
    expect(result["bigNumber"]).toBe("123456789");
    expect(result["sym"]).toBe("Symbol(test)");
  });

  it("handles Set objects correctly", () => {
    const mySet = new Set([1, "hello", true, { nested: "object" }]);
    const result = flattenAttributes({ mySet });

    expect(result["mySet.[0]"]).toBe(1);
    expect(result["mySet.[1]"]).toBe("hello");
    expect(result["mySet.[2]"]).toBe(true);
    expect(result["mySet.[3].nested"]).toBe("object");
  });

  it("handles nested Set objects correctly", () => {
    const mySet = new Set([1, 2, 3, { nested: "object" }]);
    const result = flattenAttributes({ mySet });
    expect(result["mySet.[0]"]).toBe(1);
    expect(result["mySet.[1]"]).toBe(2);
    expect(result["mySet.[2]"]).toBe(3);
    expect(result["mySet.[3].nested"]).toBe("object");
  });

  it("handles Map objects correctly", () => {
    const myMap = new Map();
    myMap.set("key1", "value1");
    myMap.set("key2", 42);
    myMap.set(123, "numeric key");

    const result = flattenAttributes({ myMap });

    expect(result["myMap.key1"]).toBe("value1");
    expect(result["myMap.key2"]).toBe(42);
    expect(result["myMap.123"]).toBe("numeric key");
  });

  it("handles nested Map objects correctly", () => {
    const myMap = new Map();
    myMap.set("key1", {
      key2: "value2",
      key3: 42,
    });
    const result = flattenAttributes({ myMap });
    expect(result["myMap.key1.key2"]).toBe("value2");
    expect(result["myMap.key1.key3"]).toBe(42);
  });

  it("handles File objects correctly", () => {
    if (typeof File !== "undefined") {
      const file = new File(["content"], "test.txt", {
        type: "text/plain",
        lastModified: 1640995200000,
      });
      const result = flattenAttributes({ file });

      expect(result["file.name"]).toBe("test.txt");
      expect(result["file.type"]).toBe("text/plain");
      expect(result["file.size"]).toBe(7); // "content" is 7 bytes
      expect(result["file.lastModified"]).toBe(1640995200000);
    }
  });

  it("handles ReadableStream objects correctly", () => {
    if (typeof ReadableStream !== "undefined") {
      const stream = new ReadableStream();
      const result = flattenAttributes({ stream });

      expect(result["stream.type"]).toBe("ReadableStream");
      expect(result["stream.locked"]).toBe(false);
    }
  });

  it("handles Promise objects correctly", () => {
    const resolvedPromise = Promise.resolve("value");
    const rejectedPromise = Promise.reject(new Error("failed"));
    const pendingPromise = new Promise(() => {}); // Never resolves

    // Catch the rejection to avoid unhandled promise rejection warnings
    rejectedPromise.catch(() => {});

    const result = flattenAttributes({
      resolved: resolvedPromise,
      rejected: rejectedPromise,
      pending: pendingPromise,
    });

    expect(result["resolved"]).toBe("[Promise object]");
    expect(result["rejected"]).toBe("[Promise object]");
    expect(result["pending"]).toBe("[Promise object]");
  });

  it("handles RegExp objects correctly", () => {
    const regex = /hello.*world/gim;
    const result = flattenAttributes({ regex });

    expect(result["regex.source"]).toBe("hello.*world");
    expect(result["regex.flags"]).toBe("gim");
  });

  it("handles URL objects correctly", () => {
    if (typeof URL !== "undefined") {
      const url = new URL("https://example.com:8080/path?query=value#fragment");
      const result = flattenAttributes({ url });

      expect(result["url.href"]).toBe("https://example.com:8080/path?query=value#fragment");
      expect(result["url.protocol"]).toBe("https:");
      expect(result["url.host"]).toBe("example.com:8080");
      expect(result["url.pathname"]).toBe("/path");
    }
  });

  it("handles ArrayBuffer correctly", () => {
    const buffer = new ArrayBuffer(16);
    const result = flattenAttributes({ buffer });

    expect(result["buffer.byteLength"]).toBe(16);
  });

  it("handles TypedArrays correctly", () => {
    const uint8Array = new Uint8Array([1, 2, 3, 4]);
    const int32Array = new Int32Array([100, 200, 300]);

    const result = flattenAttributes({
      uint8: uint8Array,
      int32: int32Array,
    });

    expect(result["uint8.constructor"]).toBe("Uint8Array");
    expect(result["uint8.length"]).toBe(4);
    expect(result["uint8.byteLength"]).toBe(4);
    expect(result["uint8.byteOffset"]).toBe(0);

    expect(result["int32.constructor"]).toBe("Int32Array");
    expect(result["int32.length"]).toBe(3);
    expect(result["int32.byteLength"]).toBe(12); // 3 * 4 bytes
    expect(result["int32.byteOffset"]).toBe(0);
  });

  it("handles complex mixed object with all special types", () => {
    const complexObj = {
      error: new Error("Test error"),
      func: function testFunc() {},
      date: new Date("2023-01-01"),
      mySet: new Set([1, 2, 3]),
      myMap: new Map([["key", "value"]]),
      regex: /test/gi,
      bigint: BigInt(999),
      symbol: Symbol("test"),
    };

    const result = flattenAttributes(complexObj);

    // Verify we get reasonable representations for all types
    expect(result["error.name"]).toBe("Error");
    expect(result["func"]).toBe("[Function: testFunc]");
    expect(result["date"]).toBe("2023-01-01T00:00:00.000Z");
    expect(result["regex.source"]).toBe("test");
    expect(result["bigint"]).toBe("999");
    expect(typeof result["symbol"]).toBe("string");
  });

  it("respects maxDepth limit", () => {
    const obj = {
      a: {
        b: {
          c: {
            d: {
              e: {
                f: "deep",
              },
            },
          },
        },
      },
    };

    // With maxDepth of 3, should not include keys deeper than 3 levels
    const result = flattenAttributes(obj, undefined, undefined, 3);

    // a.b.c should exist (depth 3)
    expect(result["a.b.c"]).toBeUndefined(); // c is an object, not a leaf
    // a.b.c.d should not exist (would require going to depth 4)
    expect(result["a.b.c.d"]).toBeUndefined();
    expect(result["a.b.c.d.e.f"]).toBeUndefined();
  });

  it("does not crash with deeply nested objects", () => {
    // Create object iteratively with 500 levels of nesting
    let deepObj: any = { value: "leaf" };
    for (let i = 0; i < 500; i++) {
      deepObj = { n: deepObj };
    }

    // Should complete without stack overflow
    expect(() => flattenAttributes(deepObj)).not.toThrow();
  });

  it("does not crash with deeply nested arrays", () => {
    // Create deeply nested array structure iteratively
    let deepArray: any = ["leaf"];
    for (let i = 0; i < 500; i++) {
      deepArray = [deepArray];
    }

    // Should complete without stack overflow
    expect(() => flattenAttributes({ arr: deepArray })).not.toThrow();
  });
});

describe("unflattenAttributes", () => {
  it("returns the original object for primitive types", () => {
    // @ts-expect-error
    expect(unflattenAttributes("testString")).toEqual("testString");
    // @ts-expect-error
    expect(unflattenAttributes(12345)).toEqual(12345);
    // @ts-expect-error
    expect(unflattenAttributes(true)).toEqual(true);
  });

  it("correctly reconstructs an object from flattened attributes", () => {
    const flattened = {
      "level1.level2.value": "test",
      "level1.array.[0]": 1,
      "level1.array.[1]": 2,
      "level1.array.[2]": 3,
    };
    const expected = {
      level1: {
        level2: {
          value: "test",
        },
        array: [1, 2, 3],
      },
    };
    expect(unflattenAttributes(flattened)).toEqual(expected);
  });

  it("handles complex nested objects with mixed types", () => {
    const flattened = {
      "user.details.name": "John Doe",
      "user.details.age": 30,
      "user.preferences.colors.[0]": "blue",
      "user.preferences.colors.[1]": "green",
      "user.active": true,
    };
    const expected = {
      user: {
        details: {
          name: "John Doe",
          age: 30,
        },
        preferences: {
          colors: ["blue", "green"],
        },
        active: true,
      },
    };
    expect(unflattenAttributes(flattened)).toEqual(expected);
  });

  it("correctly identifies arrays vs objects", () => {
    const flattened = {
      "array.[0]": 1,
      "array.[1]": 2,
      "object.key": "value",
    };
    const expected = {
      array: [1, 2],
      object: {
        key: "value",
      },
    };
    expect(unflattenAttributes(flattened)).toEqual(expected);
  });

  it("rehydrates circular references correctly", () => {
    const flattened = {
      name: "Alice",
      "blogPosts.[0].title": "Post 1",
      "blogPosts.[0].author": "$@circular((",
    };

    const result = unflattenAttributes(flattened);
    expect(result).toEqual({
      name: "Alice",
      blogPosts: [{ title: "Post 1", author: "[Circular Reference]" }],
    });
  });

  it("respects maxDepth limit and skips overly deep keys", () => {
    // Create a flattened object with keys at various depths
    const flattened = {
      "a.b.c": "shallow", // depth 3 - should be included
      "a.b.c.d.e.f.g": "deep", // depth 7 - should be skipped with maxDepth=5
      "x.y": "also shallow", // depth 2 - should be included
    };

    const result = unflattenAttributes(flattened, undefined, 5);

    // Shallow keys should be included
    expect(result).toHaveProperty("a.b.c", "shallow");
    expect(result).toHaveProperty("x.y", "also shallow");

    // Deep key should be skipped (not create the nested structure)
    expect((result as any)?.a?.b?.c?.d?.e?.f?.g).toBeUndefined();
  });

  it("uses default maxDepth of 128", () => {
    // Create a key with 129 parts - should be skipped
    const deepKey = Array(129).fill("x").join(".");
    const flattened = {
      [deepKey]: "too deep",
      "a.b": "shallow",
    };

    const result = unflattenAttributes(flattened);

    // Shallow key should work
    expect(result).toHaveProperty("a.b", "shallow");

    // Deep key should be skipped
    let current: any = result;
    for (let i = 0; i < 129 && current; i++) {
      current = current?.x;
    }
    expect(current).toBeUndefined();
  });

  // Defends against external OTLP producers that emit both a leaf value and a
  // nested path through the same prefix in one attribute map (e.g. AI SDK
  // telemetry on certain models). The flattener can't produce these, but the
  // unflattener used to crash with TypeError when it tried to descend into a
  // primitive sibling.
  it("does not throw when a scalar precedes a deeper path at the same prefix", () => {
    expect(() => unflattenAttributes({ "a.b": "scalar", "a.b.c": "value" })).not.toThrow();
    expect(unflattenAttributes({ "a.b": "scalar", "a.b.c": "value" })).toEqual({
      a: { b: { c: "value" } },
    });
  });

  it("does not throw when a deeper path precedes a scalar at the same prefix", () => {
    expect(() => unflattenAttributes({ "a.b.c": "value", "a.b": "scalar" })).not.toThrow();
    expect(unflattenAttributes({ "a.b.c": "value", "a.b": "scalar" })).toEqual({
      a: { b: "scalar" },
    });
  });

  it("treats an intermediate null sentinel as overwritable when a deeper path follows", () => {
    expect(() => unflattenAttributes({ "a.b": "$@null((", "a.b.c": "value" })).not.toThrow();
    expect(unflattenAttributes({ "a.b": "$@null((", "a.b.c": "value" })).toEqual({
      a: { b: { c: "value" } },
    });
  });

  it("does not throw when a scalar prefix conflicts with a numeric-index path", () => {
    expect(() => unflattenAttributes({ "a.b": "scalar", "a.b.[0]": "indexed" })).not.toThrow();
    expect(unflattenAttributes({ "a.b": "scalar", "a.b.[0]": "indexed" })).toEqual({
      a: { b: ["indexed"] },
    });
  });

  it("converts an existing object slot to an array when a numeric-index path follows", () => {
    expect(() => unflattenAttributes({ "a.b.c": "value", "a.b.[0]": "indexed" })).not.toThrow();
    expect(unflattenAttributes({ "a.b.c": "value", "a.b.[0]": "indexed" })).toEqual({
      a: { b: ["indexed"] },
    });
  });

  it("keeps top-level numeric object keys as an object instead of an array", () => {
    expect(unflattenAttributes({ "0": "a", "2": "b" })).toEqual({ "0": "a", "2": "b" });
  });

  it("does not throw RangeError on a large numeric map key", () => {
    expect(() => unflattenAttributes({ "4294967296": "id" })).not.toThrow();
    expect(unflattenAttributes({ "4294967296": "id" })).toEqual({ "4294967296": "id" });
  });

  it("keeps array indices far beyond the input size as object keys", () => {
    expect(unflattenAttributes({ "[4294967295]": "x" })).toEqual({ "4294967295": "x" });
    expect(unflattenAttributes({ "a.[4294967294]": "x" })).toEqual({ a: { "4294967294": "x" } });
  });

  it("keeps every entry of an array that mixes nearby and oversized indices", () => {
    const expected = { a: { "0": "first", "2000": "far" } };
    expect(unflattenAttributes({ "a.[0]": "first", "a.[2000]": "far" })).toEqual(expected);
    expect(unflattenAttributes({ "a.[2000]": "far", "a.[0]": "first" })).toEqual(expected);
  });

  it("ignores skipped keys when deciding whether an array is oversized", () => {
    expect(unflattenAttributes({ "a.[0]": "ok", "a.[2000].__proto__.x": "ignored" })).toEqual({
      a: ["ok"],
    });
    expect(unflattenAttributes({ "a.[0]": "first", "a.[2000]": "far" }, ["a.[2000]"])).toEqual({
      a: ["first"],
    });
  });
});
