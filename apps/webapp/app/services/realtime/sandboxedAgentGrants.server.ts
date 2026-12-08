import type { RbacResource, RbacSubject } from "@trigger.dev/plugins";
import type { ApiAuthenticationResultSuccess } from "~/services/apiAuth.server";
import { sandboxTasksEnabled } from "~/v3/sandboxTasksFlag.server";

/**
 * Narrow session grants a sandbox run token holds for the session it was started for, in place of
 * the broad `sessions` grants a chat agent's runtime would otherwise need.
 */
export type SandboxedAgentGrant = "sessionSnapshots" | "sessionPins" | "sessionHandoffs";

/** True when a route may accept a narrow grant: a run token in an org with sandbox tasks. */
export function acceptsSandboxedAgentGrants(
  subject: RbacSubject,
  authentication: ApiAuthenticationResultSuccess
): boolean {
  return (
    subject.type === "runToken" &&
    sandboxTasksEnabled(authentication.environment.organization.featureFlags)
  );
}

/**
 * The resource for a narrow grant. Keyed by the session's friendlyId only: an externalId is chosen
 * by the caller and could equal another session's friendlyId.
 */
export function sandboxedAgentGrantResource(
  grant: SandboxedAgentGrant,
  session: { friendlyId: string }
): RbacResource {
  return { type: grant, id: session.friendlyId };
}
