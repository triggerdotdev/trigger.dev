import type { Attributes, Counter, Meter, Tracer } from "@opentelemetry/api";
import type { StaffAccessController } from "@trigger.dev/plugins";
import { env } from "~/env.server";
import { singleton } from "~/utils/singleton";
import { meter, tracer } from "~/v3/tracer.server";
import { getStaffAccessController } from "./staffAccess.server";
import { observeStaffPluginCalls, type StaffPluginCall } from "./staffAccessDecision";

/**
 * Metrics and traces for the staff access plugin. Admins never reach the plugin, so these count
 * grant holders only.
 *
 * `staff_access.plugin_calls`, by `call` and `outcome`: errors and timeouts mean grant holders
 * are being refused because the plugin is broken or slow, not because of their grants.
 *
 * `staff_access.plugin_loaded`, 1 or 0, only where REQUIRE_PLUGINS=1: at 0 every grant holder this
 * process serves is refused. Elsewhere a missing plugin is normal, so nothing is reported.
 */
export function initStaffAccessTelemetry(): void {
  singleton("staffAccessTelemetry", () => {
    const calls = meter.createCounter("staff_access.plugin_calls", {
      description: "Calls to the staff access plugin, by call and outcome",
    });
    observeStaffPluginCalls((call) => recordStaffPluginCall(call, calls, tracer));
    if (env.REQUIRE_PLUGINS === "1") observePluginLoaded(meter, getStaffAccessController);
    return true;
  });
}

/** One plugin call: a count (low-cardinality attributes only) and a span with the detail. */
export function recordStaffPluginCall(
  call: StaffPluginCall,
  calls: Pick<Counter, "add">,
  spans: Pick<Tracer, "startSpan">
): void {
  calls.add(1, { call: call.call, outcome: call.outcome });
  const attributes: Attributes = {
    "staff_access.call": call.call,
    "staff_access.outcome": call.outcome,
  };
  if (call.capability) attributes["staff_access.capability"] = call.capability;
  if (call.grantId) attributes["staff_access.grant_id"] = call.grantId;
  spans.startSpan("staffAccess.check", { startTime: call.startedAt, attributes }).end();
}

/** Loads the plugin now and reports whether it loaded once that settles; no query per observation. */
export function observePluginLoaded(
  meter: Pick<Meter, "createObservableGauge">,
  controller: () => Promise<StaffAccessController | null>
): void {
  let loaded: number | undefined;
  void controller().then(
    (c) => (loaded = c ? 1 : 0),
    () => (loaded = 0)
  );
  meter
    .createObservableGauge("staff_access.plugin_loaded", {
      description: "1 when the staff access plugin loaded in this process, 0 when it did not",
    })
    .addCallback((result) => {
      if (loaded !== undefined) result.observe(loaded);
    });
}
