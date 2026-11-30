import type { ActiveRunFeedReader } from "@internal/run-store";

export type RunsReplicationBootInputs = {
  /** The read of a run's state. Absent until the active run record registers its store. */
  memoryDbReader?: ActiveRunFeedReader;
  /** This process can store runs in MemoryDB. False until wired to the store's registration. */
  hasMemoryDbRunStore: boolean;
};

/** What the runs replication boot needs from other parts of the process. Does no work. */
export function runsReplicationBootInputs(): RunsReplicationBootInputs {
  return { hasMemoryDbRunStore: false };
}
