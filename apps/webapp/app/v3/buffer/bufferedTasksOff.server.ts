import { env } from "~/env.server";

/**
 * A single-process instance (`BUFFERED_TASKS_ROLE=all`, the self-hosted default) with
 * `BUFFERED_TASKS_ENABLED` not "1": no consumer, no object store checks, and new items are refused
 * whatever the org or global flag says, since nothing would ever turn them into runs. Split roles
 * keep `BUFFERED_TASKS_ENABLED` as the fallback in `bufferedTasksEnabled` and are turned on per org.
 * Kept apart from the flag module so the consumer doesn't load the flag registry and its database.
 */
export function bufferedTasksOff(): boolean {
  return env.BUFFERED_TASKS_ROLE === "all" && env.BUFFERED_TASKS_ENABLED !== "1";
}
