import { describe, expect, it } from "vitest";
import { checkPeriod, isRunsCursor, isSessionsCursor } from "~/mcp/tools/readArguments";
import { encodeRunsCursor } from "~/services/runsRepository/runsCursor.server";

describe("checkPeriod", () => {
  it.each([
    ["1d", 86_400_000],
    ["12h", 43_200_000],
    ["30m", 1_800_000],
    ["1w", 604_800_000],
  ])("reads %s", (period, ms) => {
    expect(checkPeriod(period)).toEqual({ ok: true, ms });
  });

  it.each(["abc", "", "0d", "0h", "7x", "-1d"])("refuses %j", (period) => {
    const result = checkPeriod(period);
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ error: expect.stringContaining("is not a duration") });
  });
});

describe("cursor shape", () => {
  it("accepts server-issued cursors and refuses other text", () => {
    const internalId = "cm1abcdefghijklmnopqrstuv";
    expect({
      runsIssued: isRunsCursor(encodeRunsCursor(1, "run1")),
      runsInternal: isRunsCursor(internalId),
      runsGarbage: isRunsCursor("garbage"),
      sessionsIssued: isSessionsCursor(internalId),
      sessionsGarbage: isSessionsCursor("notarealcursor"),
    }).toEqual({
      runsIssued: true,
      runsInternal: true,
      runsGarbage: false,
      sessionsIssued: true,
      sessionsGarbage: false,
    });
  });
});
