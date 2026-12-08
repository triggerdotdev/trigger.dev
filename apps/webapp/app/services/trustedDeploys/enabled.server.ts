import { isBillingConfigured } from "~/services/platform.v3.server";

/** Trusted deploys build on the build server, which is only available alongside billing. */
export function isTrustedDeploysEnabled(): boolean {
  return isBillingConfigured();
}
