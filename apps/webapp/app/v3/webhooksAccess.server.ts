import { env } from "~/env.server";

/** Whether this instance runs hosted webhooks. */
export function webhooksEnabled() {
  return env.WEBHOOK_ENABLED === "1";
}

/** 404 unless {@link webhooksEnabled}. */
export function requireWebhooksEnabled() {
  if (!webhooksEnabled()) {
    throw new Response("Not found", { status: 404 });
  }
}
