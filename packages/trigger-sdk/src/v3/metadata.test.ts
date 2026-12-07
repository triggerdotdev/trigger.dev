import { runMetadata, type RunMetadataManager } from "@trigger.dev/core/v3";
import { describe, expect, it } from "vitest";
import { metadata } from "./metadata.js";

describe("metadata.parent and metadata.root", () => {
  // Catches: parent and root updates dropped when the SDK was imported before the run's metadata manager was set.
  it("use the metadata manager set after the SDK was imported", () => {
    const calls: string[] = [];
    const updater = (name: string) => ({
      set(key: string) {
        calls.push(`${name}.set:${key}`);
        return this;
      },
    });

    // metadata.js is already imported above, while no manager was registered.
    runMetadata.setGlobalManager({
      parent: updater("parent"),
      root: updater("root"),
    } as unknown as RunMetadataManager);

    metadata.parent.set("progress", 0.5);
    metadata.root.set("step", "two");

    expect(calls).toEqual(["parent.set:progress", "root.set:step"]);
  });
});
