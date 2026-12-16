import { $replica } from "~/db.server";
import { logger } from "~/services/logger.server";
import { singleton } from "~/utils/singleton";
import { meter } from "~/v3/tracer.server";

const PLATFORM_ADMINS_INTERVAL_MS = 5 * 60_000;

/**
 * `staff_access.platform_admins`: how many accounts hold `User.admin`, counted every 5 minutes in
 * each process. Once everyone works through grants, any value above 0 means someone
 * is using the last resort. A timer, not a cache: nothing reads the count but the gauge.
 */
export function initPlatformAdminsGauge(): void {
  singleton("staffAccessPlatformAdminsGauge", startPlatformAdminsGauge);
}

function startPlatformAdminsGauge() {
  let count: number | undefined;
  const gauge = meter.createObservableGauge("staff_access.platform_admins", {
    description: "Accounts with User.admin",
  });
  gauge.addCallback((result) => {
    if (count !== undefined) result.observe(count);
  });
  const tick = async () => {
    try {
      // A literal predicate, not a bound parameter, so the plan always uses the partial index
      // "User_admin_idx" instead of scanning every user.
      const [row] = await $replica.$queryRaw<{ count: number }[]>`
        SELECT count(*)::int AS count FROM "User" WHERE "admin" = true`;
      count = row?.count ?? 0;
      // Debug only: the gauge carries the count; this line is for local checks.
      logger.debug("Platform admins counted", { metric: "staff_access.platform_admins", count });
    } catch (error) {
      logger.warn("Platform admins count failed; keeping the last value", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };
  void tick();
  const interval = setInterval(() => void tick(), PLATFORM_ADMINS_INTERVAL_MS);
  interval.unref?.();
  return interval;
}
