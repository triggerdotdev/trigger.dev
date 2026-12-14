import { env } from "~/env.server";

/** Whether this webapp serves Trigger.dev cloud (test or prod), read from its origins. */
export function isCloud(): boolean {
  const acceptableHosts = [
    "https://cloud.trigger.dev",
    "https://test-cloud.trigger.dev",
    "https://internal.trigger.dev",
  ];

  if (acceptableHosts.includes(env.LOGIN_ORIGIN)) {
    return true;
  }

  if (env.LOGIN_ORIGIN?.endsWith(".triggerlabs.dev")) {
    return true;
  }

  if (env.PUBLIC_APP_ORIGIN && acceptableHosts.includes(env.PUBLIC_APP_ORIGIN)) {
    return true;
  }

  if (process.env.CLOUD_ENV === "development" && process.env.NODE_ENV === "development") {
    return true;
  }

  return false;
}
