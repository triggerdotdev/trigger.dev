import { parsePacket } from "@trigger.dev/core/v3";
import { describe, expect, it } from "vitest";
import { jsonBodyPacket, jsonPacket } from "./jsonBodyPacket.server";

function nestedValue(items: number, depth: number): unknown {
  let value: unknown = Array.from({ length: items }, (_, i) => i);
  for (let i = 0; i < depth; i++) value = { a: value };
  return JSON.parse(JSON.stringify(value));
}

function deepArray(depth: number): unknown {
  return JSON.parse("[".repeat(depth) + "]".repeat(depth));
}

function delivery(event: unknown) {
  return {
    event,
    headers: { "content-type": "application/json", "x-request-id": "req_1" },
    deliveryId: "whd_1",
    endpoint: { id: "wh_1", declaredId: "orders", tenantId: "t_1", metadata: { plan: "pro" } },
  };
}

describe("jsonPacket", () => {
  it.each([
    ['{"approved":true,"by":"ops","count":3,"tags":["a","b"],"meta":{"note":null}}'],
    ["[1,2.5,-3,1e21]"],
    ["null"],
    ["0"],
    ["false"],
    ['{"date":"2024-01-01T00:00:00.000Z","nested":{"list":[{"x":1}]}}'],
  ])("stores %s as JSON that parses back to the same value", async (body) => {
    const data = JSON.parse(body);
    const packet = jsonPacket(data);
    expect(packet.dataType).toBe("application/json");
    expect(await parsePacket(packet)).toEqual(data);
  });

  it("stores a string as plain text", async () => {
    const packet = jsonPacket("hello");
    expect(packet).toEqual({ data: "hello", dataType: "text/plain" });
    expect(await parsePacket(packet)).toBe("hello");
  });

  it("stores no data when there is none", () => {
    expect(jsonPacket(undefined)).toEqual({ dataType: "application/json" });
  });

  it("stores a webhook delivery output that parses back to the same value", async () => {
    const output = delivery({ order: { id: 42, lines: [{ sku: "a", qty: 2 }] }, ok: true });
    const packet = jsonPacket(output);
    expect(packet.dataType).toBe("application/json");
    expect(await parsePacket(packet)).toEqual(output);
  });

  it("serializes a large nested body quickly", () => {
    const data = nestedValue(450_000, 1_000);

    const start = performance.now();
    const packet = jsonPacket(data);
    const elapsed = performance.now() - start;

    expect(packet.dataType).toBe("application/json");
    expect(packet.data!.length).toBeGreaterThan(3_000_000);
    expect(elapsed).toBeLessThan(500);
  });

  it("serializes a webhook delivery output with a large nested event quickly", () => {
    const output = delivery(nestedValue(450_000, 1_000));

    const start = performance.now();
    const packet = jsonPacket(output);
    const elapsed = performance.now() - start;

    expect(packet.data!.length).toBeGreaterThan(3_000_000);
    expect(elapsed).toBeLessThan(500);
  });

  it("throws a clear error for data nested deeper than it can serialize", () => {
    expect(() => jsonPacket(delivery(deepArray(1_000_000)))).toThrow(
      "Data is nested too deeply to store"
    );
  });
});

describe("jsonBodyPacket", () => {
  it("returns the same packet as jsonPacket", () => {
    expect(jsonBodyPacket({ a: [1, 2] })).toEqual(jsonPacket({ a: [1, 2] }));
  });

  it("answers 400 for a body nested deeper than it can serialize", () => {
    let thrown: unknown;
    try {
      jsonBodyPacket(deepArray(1_000_000));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(400);
  });
});
