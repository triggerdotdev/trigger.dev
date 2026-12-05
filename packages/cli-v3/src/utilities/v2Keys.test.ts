import { generateChecksummedKey } from "@trigger.dev/core/v3/apiKeys";
import { describe, expect, it } from "vitest";
import { environmentFromApiKey } from "../deploy/environment.js";
import { validateAccessToken } from "./accessTokens.js";

// Checksummed v2 keys keep the v1 prefixes, which is all the CLI reads.
describe("v2 keys in the CLI", () => {
  it.each([
    ["tr_dev_", "dev"],
    ["tr_stg_", "staging"],
    ["tr_prod_", "prod"],
    ["tr_preview_", "preview"],
    ["tr_prod_sk_", "prod"],
  ])("environmentFromApiKey reads %s keys", (prefix, environment) => {
    expect(environmentFromApiKey(generateChecksummedKey(prefix, 24))).toBe(environment);
  });

  it("validateAccessToken accepts v2 PATs and OATs", () => {
    expect(validateAccessToken(generateChecksummedKey("tr_pat_", 36))).toEqual({
      success: true,
      type: "personal",
    });
    expect(validateAccessToken(generateChecksummedKey("tr_oat_", 36))).toEqual({
      success: true,
      type: "organization",
    });
  });
});
