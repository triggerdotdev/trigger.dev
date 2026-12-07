import { describe, expect, it } from "vitest";
import { childRegionFor, inheritedRegionFor } from "./childRegion";

const groups = [
  { masterQueue: "us-east-1", workloadType: "CONTAINER" as const, hidden: false },
  { masterQueue: "us-east-1-next", workloadType: "MICROVM" as const, hidden: false },
  { masterQueue: "hidden-mvm", workloadType: "MICROVM" as const, hidden: true },
  { masterQueue: "hidden-ctr", workloadType: "CONTAINER" as const, hidden: true },
];

describe("childRegionFor", () => {
  // Catches: children of a run on a hidden microVM group falling back to the default region.
  it("passes down a requested hidden microVM region", () => {
    expect(childRegionFor("hidden-mvm", "hidden-mvm", groups)).toBe("hidden-mvm");
  });

  // Catches: every child of a visible-region parent being pinned to that region.
  it("passes nothing for a visible group", () => {
    expect(childRegionFor("us-east-1-next", "us-east-1-next", groups)).toBeUndefined();
    expect(childRegionFor("us-east-1", "us-east-1", groups)).toBeUndefined();
  });

  // Catches: hidden container groups (dedicated capacity) spreading to children.
  it("passes nothing for a hidden container group", () => {
    expect(childRegionFor("hidden-ctr", "hidden-ctr", groups)).toBeUndefined();
  });

  // Catches: runs that reached microVMs by migration or an override (no region asked for) pinning
  // their children.
  it("passes nothing when no region was requested", () => {
    expect(childRegionFor(undefined, "hidden-mvm", groups)).toBeUndefined();
  });

  // Catches: a stale registry (group unknown) stamping a region.
  it("passes nothing for an unknown group", () => {
    expect(childRegionFor("gone", "gone", groups)).toBeUndefined();
  });
});

describe("inheritedRegionFor", () => {
  // Catches: a child pinned to a version with no compute template stranded on a microVM-only region.
  it("inherits only when the child's deployment has a compute template", () => {
    expect(inheritedRegionFor("hidden-mvm", "tpl-1")).toBe("hidden-mvm");
    expect(inheritedRegionFor("hidden-mvm", undefined)).toBeUndefined();
    expect(inheritedRegionFor(undefined, "tpl-1")).toBeUndefined();
  });
});
