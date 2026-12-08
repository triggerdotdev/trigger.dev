import { json } from "@remix-run/server-runtime";
import { ActiveRunStoreUnavailableError } from "@internal/run-store";
import { logger } from "~/services/logger.server";

/**
 * The in-memory run store refused a write before it applied, so nothing was written and a retry
 * is safe. The one place this outcome is logged: a deadline or an unreachable store at warn, so it
 * stays visible without reaching Sentry; a store that answers and refuses writes at error, with
 * the Error object, because it lasts until someone fixes the cluster.
 */
export function activeRunStoreUnavailableResponse(
  error: unknown,
  context: Record<string, unknown>
): Response | undefined {
  if (!(error instanceof ActiveRunStoreUnavailableError)) return undefined;
  if (error.refusal === "misconfigured") {
    logger.error("In-memory run store refuses writes", {
      ...context,
      runId: error.runId,
      refusal: error.refusal,
      error,
    });
  } else {
    logger.warn("In-memory run store write not applied", {
      ...context,
      runId: error.runId,
      refusal: error.refusal,
      error: error.message,
    });
  }
  // Exposed on this answer only, so a browser caller of a CORS route can read the retry signal; a
  // route's CORS wrapper appends the headers it exposes to every answer.
  return json(
    { error: "Temporarily unavailable, please retry" },
    {
      status: 503,
      headers: { "x-should-retry": "true", "Access-Control-Expose-Headers": "x-should-retry" },
    }
  );
}
