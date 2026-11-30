import { describe, expect, it } from "vitest";
import {
  IngestForwarder,
  type IngestForwardResult,
} from "../app/v3/buffer/bufferForward.server.js";

type Item = { id: string; data?: string };

function forwarder(
  answer: (requests: { items: Item[] }[]) => IngestForwardResult[] | Error,
  limits: { maxItems?: number; maxBytes?: number } = {}
) {
  const sent: { items: Item[] }[][] = [];
  const f = new IngestForwarder<Item>({
    windowMs: 5,
    maxItems: limits.maxItems ?? 1000,
    maxBytes: limits.maxBytes ?? 1_000_000,
    send: async (requests) => {
      sent.push(requests);
      const result = answer(requests);
      if (result instanceof Error) throw result;
      return result;
    },
    toError: (result) => new Error(`status ${result.status}`),
  });
  return { f, sent };
}

describe("IngestForwarder", () => {
  // Catches: concurrent requests each sending their own forward, or one request's refusal failing others.
  it("sends concurrent requests as one forward and settles each with its own result", async () => {
    const { f, sent } = forwarder((requests) =>
      requests.map(({ items }) => ({ status: items[0].id === "b1" ? 429 : 202 }))
    );
    const outcomes = await Promise.allSettled([
      f.forward([{ id: "a1" }, { id: "a2" }]),
      f.forward([{ id: "b1" }]),
      f.forward([{ id: "c1" }]),
    ]);
    expect(sent).toHaveLength(1);
    expect(sent[0].map((r) => r.items.map((i) => i.id))).toEqual([["a1", "a2"], ["b1"], ["c1"]]);
    expect(outcomes.map((o) => o.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
    expect((outcomes[1] as PromiseRejectedResult).reason.message).toBe("status 429");
  });

  // Catches: a failed forward resolving some of its requests.
  it("fails every request in a forward that fails as a whole", async () => {
    const { f } = forwarder(() => new Error("down"));
    const outcomes = await Promise.allSettled([f.forward([{ id: "a" }]), f.forward([{ id: "b" }])]);
    expect(outcomes.map((o) => o.status)).toEqual(["rejected", "rejected"]);
  });

  // Catches: a batch growing past the item or byte budget.
  it("starts a new forward at the item and byte budgets", async () => {
    const byItems = forwarder((r) => r.map(() => ({ status: 202 })), { maxItems: 3 });
    await Promise.all([
      byItems.f.forward([{ id: "1" }, { id: "2" }]),
      byItems.f.forward([{ id: "3" }, { id: "4" }]),
      byItems.f.forward([{ id: "5" }]),
    ]);
    expect(byItems.sent.map((s) => s.length)).toEqual([1, 2]);

    const byBytes = forwarder((r) => r.map(() => ({ status: 202 })), { maxBytes: 10 });
    await Promise.all([
      byBytes.f.forward([{ id: "1", data: "123456" }]),
      byBytes.f.forward([{ id: "2", data: "123456" }]),
    ]);
    expect(byBytes.sent.map((s) => s.length)).toEqual([1, 1]);
  });
});
