import { env } from "~/env.server";
import { effectiveEventStore } from "./effectiveEventStore";

/** The Logs page searches ClickHouse v2, so it works only where task events are stored there. */
export function logsAvailable(): boolean {
  return (
    effectiveEventStore(
      env.EVENT_REPOSITORY_DEFAULT_STORE,
      env.EVENT_REPOSITORY_V1_REROUTE_ENABLED
    ) === "clickhouse_v2"
  );
}
