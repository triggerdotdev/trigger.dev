import { describe, expect, it } from "vitest";
import { hasReservedPrismaJsonKey } from "./reservedJsonKeys.js";

describe("hasReservedPrismaJsonKey", () => {
  it("finds the reserved key at the root", () => {
    expect(hasReservedPrismaJsonKey({ __prismaRawParameters__: true, values: [] })).toBe(true);
  });

  it("finds the reserved key whatever its value", () => {
    expect(hasReservedPrismaJsonKey({ __prismaRawParameters__: false })).toBe(true);
    expect(hasReservedPrismaJsonKey({ __prismaRawParameters__: null })).toBe(true);
  });

  it("finds the reserved key in nested objects and arrays", () => {
    expect(hasReservedPrismaJsonKey({ a: { b: { __prismaRawParameters__: true } } })).toBe(true);
    expect(hasReservedPrismaJsonKey([1, [2, { __prismaRawParameters__: true }]])).toBe(true);
    expect(hasReservedPrismaJsonKey({ $type: "Json", value: { __prismaRawParameters__: 1 } })).toBe(
      true
    );
  });

  it("accepts ordinary JSON", () => {
    expect(hasReservedPrismaJsonKey(undefined)).toBe(false);
    expect(hasReservedPrismaJsonKey(null)).toBe(false);
    expect(hasReservedPrismaJsonKey("__prismaRawParameters__")).toBe(false);
    expect(hasReservedPrismaJsonKey(42)).toBe(false);
    expect(hasReservedPrismaJsonKey({ values: { $type: "Json", value: "{}" } })).toBe(false);
    expect(hasReservedPrismaJsonKey({ a: ["__prismaRawParameters__"], b: { c: null } })).toBe(
      false
    );
    expect(hasReservedPrismaJsonKey([])).toBe(false);
  });

  it("ignores inherited keys", () => {
    const value = Object.create({ __prismaRawParameters__: true });
    value.a = 1;
    expect(hasReservedPrismaJsonKey(value)).toBe(false);
  });

  it("walks deep nesting without recursion", () => {
    let value: unknown = { __prismaRawParameters__: true };
    for (let i = 0; i < 100_000; i++) value = [value];
    expect(hasReservedPrismaJsonKey(value)).toBe(true);
  });
});
