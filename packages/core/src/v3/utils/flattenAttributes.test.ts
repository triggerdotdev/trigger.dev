import { describe, expect, it } from "vitest";
import { CIRCULAR_REFERENCE_SENTINEL, flattenAttributes } from "./flattenAttributes.js";

describe("flattenAttributes", () => {
  it("keeps both properties when they reference the same object", () => {
    const account = { id: "acct_A" };

    expect(flattenAttributes({ billing: account, shipping: account })).toEqual({
      "billing.id": "acct_A",
      "shipping.id": "acct_A",
    });
  });

  it("still reports a reference back to an ancestor", () => {
    const node: any = { name: "root" };
    node.self = node;

    expect(flattenAttributes({ node })).toEqual({
      "node.name": "root",
      "node.self": CIRCULAR_REFERENCE_SENTINEL,
    });
  });

  it("terminates when a shared graph expands exponentially", { timeout: 2000 }, () => {
    let node: any = { leaf: true };
    for (let i = 0; i < 40; i++) {
      node = { a: node, b: node };
    }

    // 2^40 paths without a bound on the objects walked
    expect(typeof flattenAttributes(node)).toBe("object");
  });

  it("does not spend the budget on objects that have nothing to emit", () => {
    const payload: Record<string, unknown> = {};
    for (let i = 0; i < 20_000; i++) {
      payload[`empty${i}`] = {};
    }
    payload.last = { id: "kept" };

    expect(flattenAttributes(payload)["last.id"]).toBe("kept");
  });
});
