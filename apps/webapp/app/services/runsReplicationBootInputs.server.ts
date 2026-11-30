import type { ActiveRunFeedReader } from "@internal/run-store";
import { memoryDbRunStore } from "~/v3/memoryDbRunStore.server";

export type RunsReplicationBootInputs = {
  /** The read of a run's state. Absent until the active run record registers its store. */
  memoryDbReader?: ActiveRunFeedReader;
  /** This process can store runs in MemoryDB: true when memoryDbRunStore() returns a store. */
  hasMemoryDbRunStore: boolean;
};

/** What the runs replication boot needs from other parts of the process. Does no work. */
export function runsReplicationBootInputs(): RunsReplicationBootInputs {
  return { hasMemoryDbRunStore: memoryDbRunStore() !== undefined };
}
