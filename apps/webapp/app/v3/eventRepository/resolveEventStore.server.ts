import { effectiveEventStore } from "./effectiveEventStore";

type ResolveEventStoreOptions = {
  /** Set for child runs, which inherit their parent's store. */
  parentStore?: string;
  defaultStore: "postgres" | "clickhouse" | "clickhouse_v2";
  v1RerouteEnabled: boolean;
};

/** The effective event store for a new run, or the configured store when there's no parent. */
export function resolveEventStore({
  parentStore,
  defaultStore,
  v1RerouteEnabled,
}: ResolveEventStoreOptions): string {
  return effectiveEventStore(parentStore ?? defaultStore, v1RerouteEnabled);
}
