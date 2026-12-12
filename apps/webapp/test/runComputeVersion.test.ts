import { describe, expect, it } from "vitest";
import { runComputeVersion } from "~/v3/runComputeVersion";

describe("runComputeVersion", () => {
  it("shows v1 for a run on the container lane", () => {
    expect(runComputeVersion("container")).toBe("v1");
  });

  it("shows v2 for a run on the microVM lane", () => {
    expect(runComputeVersion("microvm")).toBe("v2");
  });

  it("shows nothing for a run without a known lane", () => {
    for (const workerLane of [undefined, null, "", "gpu"]) {
      expect(runComputeVersion(workerLane)).toBeUndefined();
    }
  });
});
