import type { ActiveRunFeedReader } from "@internal/run-store";
import { memoryDbRunStore } from "~/v3/memoryDbRunStore.server";

export type RunsReplicationBootInputs = {
  /** The read of a run's state: the MemoryDB run store, where this process has one. */
  memoryDbReader?: ActiveRunFeedReader;
  /** This process can store runs in MemoryDB: true when memoryDbRunStore() returns a store. */
  hasMemoryDbRunStore: boolean;
};

/** What the runs replication boot needs from other parts of the process. Does no work. */
export function runsReplicationBootInputs(): RunsReplicationBootInputs {
  const store = memoryDbRunStore();
  return store
    ? { memoryDbReader: store, hasMemoryDbRunStore: true }
    : { hasMemoryDbRunStore: false };
}
