import { describe, expect, it } from "vitest";
import { BufferRequestBody } from "../src/v3/schemas/api.js";

describe("BufferRequestBody", () => {
  // Catches: an unbounded payloadType stored with every item and its run's payload while the
  // byte caps count only the payload itself.
  it("refuses a payloadType longer than a media type", () => {
    const body = (payloadType: string) => ({ items: [{ payload: "x", options: { payloadType } }] });
    expect(BufferRequestBody.safeParse(body("application/super+json")).success).toBe(true);
    expect(BufferRequestBody.safeParse(body("z".repeat(129))).success).toBe(false);
  });
});
