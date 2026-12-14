// Catches: one invalid stored override made mergeOrgFeatureFlags drop every override of the org,
// so the side menu and docs routes disagreed with flag(), which reads each key on its own.
import { describe, expect, it, vi } from "vitest";
import { mergeOrgFeatureFlags } from "~/v3/featureFlags.server";

vi.mock("~/db.server", () => ({ prisma: {}, $replica: {} }));

const globals = { hasDocsPanel: false, hasRemoteMcp: false, alertsEnabled: true };

describe("mergeOrgFeatureFlags", () => {
  it("keeps the valid overrides when another one is invalid", () => {
    const merged = mergeOrgFeatureFlags(globals, {
      hasRemoteMcp: true,
      alertsEnabled: "yes",
    });

    expect(merged).toEqual({ hasDocsPanel: false, hasRemoteMcp: true, alertsEnabled: true });
  });

  it("returns what it did before for valid, empty and non-object overrides", () => {
    expect(mergeOrgFeatureFlags(globals, { hasDocsPanel: "true", hasRemoteMcp: true })).toEqual({
      hasDocsPanel: true,
      hasRemoteMcp: true,
      alertsEnabled: true,
    });
    expect(mergeOrgFeatureFlags(globals, { notAFlag: true })).toEqual(globals);
    for (const stored of [null, undefined, {}, "flags", 1, [true]]) {
      expect(mergeOrgFeatureFlags(globals, stored)).toEqual(globals);
    }
  });
});
