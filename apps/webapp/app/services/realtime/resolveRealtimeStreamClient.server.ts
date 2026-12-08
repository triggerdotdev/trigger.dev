import { env } from "~/env.server";
import { realtimeClient } from "../realtimeClientGlobal.server";
import { type RealtimeStreamClient } from "./nativeRealtimeClient.server";
import { getNativeRealtimeClient } from "./nativeRealtimeClientInstance.server";
import { getShadowRealtimeClient } from "./shadowRealtimeClientInstance.server";

// REALTIME_BACKEND_NATIVE_ENABLED is the master switch; REALTIME_BACKEND_DEFAULT picks the backend.
const nativeBackendEnabled = env.REALTIME_BACKEND_NATIVE_ENABLED === "1";

export function resolveRealtimeStreamClient(): RealtimeStreamClient {
  if (!nativeBackendEnabled) {
    return realtimeClient;
  }

  switch (env.REALTIME_BACKEND_DEFAULT) {
    case "native":
      return getNativeRealtimeClient();
    case "shadow":
      // The client is still served Electric; the native path is diffed in the background.
      return getShadowRealtimeClient();
    case "electric":
    default:
      return realtimeClient;
  }
}
