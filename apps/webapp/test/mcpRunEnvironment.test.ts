import { markReadReplicaClient } from "@internal/run-store";
import { describe, expect, it } from "vitest";
import {
  findRunEnvironment,
  findRunProjectId,
  type RunReads,
} from "~/mcp/tools/runEnvironment.server";

function reads(branded: boolean) {
  const clients: unknown[] = [];
  const control = {
    runtimeEnvironment: {
      findFirst: async () => ({ type: "STAGING", branchName: null, parentEnvironmentId: null }),
    },
  };
  const replica = branded ? markReadReplicaClient(control) : control;
  const store = {
    findRun: async (_where: unknown, _args: unknown, client: unknown) => {
      clients.push(client);
      return { projectId: "project_1", runtimeEnvironmentId: "env_1" };
    },
  };
  return { clients, replica, reads: { store, replica } as unknown as RunReads };
}

describe("run lookups by run id", () => {
  it("read through the run store's own path unless the control plane has a real replica", async () => {
    const plain = reads(false);
    const branded = reads(true);

    for (const { reads: through } of [plain, branded]) {
      await findRunProjectId("run_1", ["project_1"], through);
      await findRunEnvironment("run_1", "project_1", through);
    }

    expect({ plain: plain.clients, branded: branded.clients }).toEqual({
      plain: [undefined, undefined],
      branded: [branded.replica, branded.replica],
    });
    expect(branded.clients.every((client) => client === branded.replica)).toBe(true);
  });
});
