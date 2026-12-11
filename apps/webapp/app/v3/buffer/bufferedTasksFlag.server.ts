import { env } from "~/env.server";
import { FEATURE_FLAG, isPlainFlagObject } from "~/v3/featureFlags";
import { globalFlagsRegistry } from "~/v3/globalFlagsRegistry.server";
import { bufferedTasksOff } from "./bufferedTasksOff.server";

/**
 * Whether the org may buffer new items: its own flag, else the global flag, else
 * `BUFFERED_TASKS_ENABLED` (on by default, so self-hosted instances have it).
 */
export function bufferedTasksEnabled(orgFeatureFlags: unknown): boolean {
  if (bufferedTasksOff()) return false;
  const org = isPlainFlagObject(orgFeatureFlags)
    ? orgFeatureFlags[FEATURE_FLAG.bufferedTasks]
    : undefined;
  if (typeof org === "boolean") return org;
  const global = globalFlagsRegistry.current()?.[FEATURE_FLAG.bufferedTasks];
  if (typeof global === "boolean") return global;
  return env.BUFFERED_TASKS_ENABLED === "1";
}
