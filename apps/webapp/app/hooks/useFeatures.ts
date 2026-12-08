import { useTypedRouteLoaderData } from "remix-typedjson";
import { type loader } from "../root";
import type { TriggerFeatures } from "~/features.server";

export function useFeatures(): TriggerFeatures {
  const routeMatch = useTypedRouteLoaderData<typeof loader>("root");

  return (
    routeMatch?.features ?? {
      isManagedCloud: false,
      hasPrivateConnections: false,
      webhooksEnabled: false,
      logsAvailable: false,
      isMcpServerEnabled: false,
      queueMetricsQueryTables: false,
      queueMetricsEnabled: true,
      alertsConfigured: false,
    }
  );
}
