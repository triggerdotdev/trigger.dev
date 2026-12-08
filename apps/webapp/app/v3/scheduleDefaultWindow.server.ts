import { env } from "~/env.server";
import { NEW_SCHEDULE_DEFAULT_WINDOW_DURATION_SECONDS } from "~/v3/scheduleWindow.server";

/**
 * The default spread window a schedule created right now would capture, in seconds, or `null`
 * when SCHEDULE_DEFAULT_WINDOW_ENABLED is off. A schedule captures this at creation time,
 * permanently; changing the setting later does not backfill or un-enroll existing rows.
 */
export function newScheduleDefaultWindowSeconds(): number | null {
  return env.SCHEDULE_DEFAULT_WINDOW_ENABLED ? NEW_SCHEDULE_DEFAULT_WINDOW_DURATION_SECONDS : null;
}
