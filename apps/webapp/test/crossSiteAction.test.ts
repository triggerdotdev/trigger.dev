import { throwIfPotentialCSRFAttack } from "@remix-run/server-runtime/dist/actions.js";
import { describe, expect, it } from "vitest";
import { isCrossSiteActionRefusal } from "~/utils/crossSiteAction";

function refusal(headers: Record<string, string>): unknown {
  try {
    throwIfPotentialCSRFAttack(new Headers(headers));
  } catch (error) {
    return error;
  }
  return undefined;
}

describe("cross-site action refusal", () => {
  // Catches: a Remix upgrade changing the message, which would send refusals back to 500.
  it("recognises both errors Remix throws for a cross-site action", () => {
    const mismatch = refusal({ origin: "https://evil.example", host: "app.example" });
    const forwarded = refusal({
      origin: "https://evil.example",
      "x-forwarded-host": "app.example",
    });
    const noHost = refusal({ origin: "https://evil.example" });
    expect([mismatch, forwarded, noHost].map(isCrossSiteActionRefusal)).toEqual([true, true, true]);
  });

  it("leaves other errors alone", () => {
    expect(refusal({ origin: "https://app.example", host: "app.example" })).toBeUndefined();
    expect(isCrossSiteActionRefusal(new Error("Aborting the action."))).toBe(false);
    expect(isCrossSiteActionRefusal("`x-forwarded-host` or `host` headers are not provided.")).toBe(
      false
    );
  });
});
