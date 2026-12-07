import { describe, expect, it } from "vitest";
import { runRuntimeFor } from "./runRuntime";

describe("runRuntimeFor", () => {
  // Catches: a container supervisor taking a shared any run and reporting the group's microvm.
  it("trusts the supervisor's stamped lane over the queue", () => {
    expect(runRuntimeFor("container", "us-west-2:v2:ondemand:fresh:any:stable")).toBe("container");
    expect(runRuntimeFor("microvm", "us-west-2:v2:ondemand:fresh:any:stable")).toBe("microvm");
    expect(runRuntimeFor("container", "us-west-2")).toBe("container");
  });

  // Catches: an older supervisor with no stamp losing the runtime a v2 queue records.
  it("falls back to a v2 queue's compute or container compat", () => {
    expect(runRuntimeFor(undefined, "us-west-2:v2:ondemand:fresh:compute:stable")).toBe("microvm");
    expect(runRuntimeFor(undefined, "us-west-2:v2:ondemand:restore:container:canary")).toBe(
      "container"
    );
    expect(runRuntimeFor("bogus", "us-west-2:v2:ondemand:fresh:compute:stable")).toBe("microvm");
  });

  // Catches: guessing a runtime when neither the worker nor the queue records one.
  it("stays unset for unstamped any lanes, legacy queues and bad names", () => {
    expect(runRuntimeFor(undefined, "us-west-2:v2:ondemand:fresh:any:stable")).toBeUndefined();
    expect(runRuntimeFor(undefined, "us-west-2")).toBeUndefined();
    expect(runRuntimeFor(undefined, null)).toBeUndefined();
    expect(runRuntimeFor(undefined, "a:b:c")).toBeUndefined();
  });
});
