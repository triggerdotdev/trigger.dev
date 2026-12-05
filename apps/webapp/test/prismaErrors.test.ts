import { describe, expect, it } from "vitest";
import { Prisma } from "@trigger.dev/database";
import {
  hasUnstorableText,
  isDecimalTagError,
  isInfrastructureError,
  isUnstorableTextError,
} from "../app/utils/prismaErrors.js";

describe("isInfrastructureError", () => {
  it("treats a P1001 'can't reach database server' (KnownRequestError) as infrastructure", () => {
    // Prisma 6.x reports P1001 as a PrismaClientKnownRequestError with code P1001 —
    // this is the exact production shape that leaked the RDS hostname to a customer.
    const err = new Prisma.PrismaClientKnownRequestError(
      "Invalid `prisma.project.findFirst()` invocation: Can't reach database server at host:5432",
      { code: "P1001", clientVersion: "6.14.0" }
    );
    expect(isInfrastructureError(err)).toBe(true);
  });

  it("treats a PrismaClientInitializationError as infrastructure", () => {
    const err = new Prisma.PrismaClientInitializationError("init failed", "6.14.0");
    expect(isInfrastructureError(err)).toBe(true);
  });

  it("does NOT treat a query/validation error (P2002 unique constraint) as infrastructure", () => {
    const err = new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
      code: "P2002",
      clientVersion: "6.14.0",
    });
    expect(isInfrastructureError(err)).toBe(false);
  });

  it("does NOT treat a plain domain Error as infrastructure", () => {
    expect(isInfrastructureError(new Error("Project not found."))).toBe(false);
  });
});

describe("isDecimalTagError", () => {
  const tag = `{"toStringTag":"[object Decimal]"}`;
  const typeError = new TypeError("e.toFixed is not a function");

  // Catches: a Json value with decimal.js's tag, which Prisma fails to serialize, not recognized.
  // Catches: one under "$type" missed: the webapp's client clones the arguments first, and the
  // clone throws on a tag at any depth.
  it("finds the tag at any depth", () => {
    const cases: Array<[string, boolean]> = [
      [tag, true],
      [`[1,{"a":[${tag}]}]`, true],
      [`{"__proto__":${tag}}`, true],
      [`{"$type":"x","toStringTag":"[object Decimal]"}`, true],
      [`{"$type":"x","a":${tag}}`, true],
      [`{"k":{"$type":"x","a":${tag}}}`, true],
      [`[{"$type":"x","a":${tag}}]`, true],
      [`{"toStringTag":"[object Object]"}`, false],
      [`{"$type":"x","a":{"toStringTag":"Decimal"}}`, false],
      [`{"a":{"toStringTag":"[object Decimal]"}}`, true],
    ];
    for (const [json, expected] of cases) {
      expect(isDecimalTagError(typeError, JSON.parse(json)), json).toBe(expected);
    }
    expect(isDecimalTagError(typeError, undefined, JSON.parse(tag))).toBe(true);
  });

  it("needs a TypeError", () => {
    expect(isDecimalTagError(new Error("x"), JSON.parse(tag))).toBe(false);
    expect(isDecimalTagError(new RangeError("x"), JSON.parse(tag))).toBe(false);
  });

  // Catches: a walk that overflows on a long array or a deep value, inside the route's catch.
  it("walks a deep or long value without overflowing", () => {
    const deep = JSON.parse("[".repeat(20_000) + tag + "]".repeat(20_000));
    expect(isDecimalTagError(typeError, deep)).toBe(true);
    expect(isDecimalTagError(typeError, new Array(1_000_000).fill(0))).toBe(false);
  });
});

describe("isUnstorableTextError", () => {
  const unknown = (code: string) =>
    new Prisma.PrismaClientUnknownRequestError(
      `ConnectorError(ConnectorError { user_facing_error: None, kind: QueryError(PostgresError { code: "${code}", message: "x" }) })`,
      { clientVersion: "6.14.0" }
    );
  const known = (code: string, message: string) =>
    new Prisma.PrismaClientKnownRequestError(message, { code, clientVersion: "6.14.0" });

  // Catches: Postgres refusing a NUL (jsonb 22P05, text 22021) or the query engine refusing a lone
  // surrogate not recognized, so the route answered 500.
  it("matches a NUL refused by Postgres and a lone surrogate refused by the query engine", () => {
    expect(isUnstorableTextError(unknown("22P05"))).toBe(true);
    expect(isUnstorableTextError(unknown("22021"))).toBe(true);
    expect(
      isUnstorableTextError(
        known("InvalidArg", "unexpected end of hex escape at line 1 column 461")
      )
    ).toBe(true);
    expect(
      isUnstorableTextError(
        known("InvalidArg", "lone leading surrogate in hex escape at line 1 column 456")
      )
    ).toBe(true);
  });

  // Catches: a database failure or the depth refusal answered as bad text.
  it("leaves every other error alone", () => {
    expect(isUnstorableTextError(unknown("57P01"))).toBe(false);
    expect(
      isUnstorableTextError(known("InvalidArg", "recursion limit exceeded at line 1 column 9"))
    ).toBe(false);
    expect(isUnstorableTextError(known("P2002", "unexpected end of hex escape"))).toBe(false);
    expect(isUnstorableTextError(new Error('PostgresError { code: "22P05"'))).toBe(false);
  });

  // Catches: the run-ops client's errors, instances of its own generated classes, missed.
  it("matches another client's errors by name", () => {
    class Other extends Error {
      code = "InvalidArg";
      constructor(message: string) {
        super(message);
        this.name = "PrismaClientKnownRequestError";
      }
    }
    expect(isUnstorableTextError(new Other("lone leading surrogate in hex escape"))).toBe(true);
    const other = new Error('QueryError(PostgresError { code: "22021", message: "x" })');
    other.name = "PrismaClientUnknownRequestError";
    expect(isUnstorableTextError(other)).toBe(true);
  });

  // Catches: a NUL logged as a database failure at error level.
  it("is still an infrastructure error, so its message stays scrubbed", () => {
    expect(isInfrastructureError(unknown("22P05"))).toBe(true);
  });
});

describe("hasUnstorableText", () => {
  // Catches: the context blamed for a NUL in the tags, or missed when the NUL is in a key.
  it("finds a NUL or a lone surrogate in a string or a key at any depth", () => {
    const cases: Array<[string, boolean]> = [
      ['{"a":"\\u0000"}', true],
      ['{"\\u0000":1}', true],
      ['{"a":"\\ud800"}', true],
      ['{"\\udc00":1}', true],
      ['[1,{"a":["x\\ud800y"]}]', true],
      ['{"__proto__":{"a":"\\u0000"}}', true],
      ['{"a":"\\ud83d\\ude00"}', false],
      ['{"a":"0","b":[null,true,1]}', false],
    ];
    for (const [json, expected] of cases) {
      expect(hasUnstorableText(JSON.parse(json)), json).toBe(expected);
    }
    expect(hasUnstorableText(undefined, "a\u0000")).toBe(true);
    expect(hasUnstorableText(undefined, null)).toBe(false);
  });

  // Catches: a walk that tests inherited keys, which Prisma never sends.
  it("tests own keys only", () => {
    expect(hasUnstorableText(Object.create({ a: "\u0000" }))).toBe(false);
    expect(hasUnstorableText(Object.create({ "\u0000": 1 }))).toBe(false);
  });

  // Catches: a walk that overflows on a deep or long value, inside the route's catch.
  it("walks a deep or long value without overflowing", () => {
    const deep = JSON.parse("[".repeat(20_000) + '"\\u0000"' + "]".repeat(20_000));
    expect(hasUnstorableText(deep)).toBe(true);
    expect(hasUnstorableText(new Array(1_000_000).fill("a"))).toBe(false);
  });
});
