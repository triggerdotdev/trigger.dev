import { globalFlagsRegistry } from "~/v3/globalFlagsRegistry.server";
import { controlPlaneResolver } from "~/v3/runOpsMigration/controlPlaneResolver.server";
import { memoryDbStoreRegistered } from "~/v3/runStore.server";
import { memoryDbOpensFor } from "~/v3/utils/runResidencyGate.server";
import { orgFlags } from "~/v3/featureFlags.server";

/**
 * What a token completion adds to its `engine.completeWaitpoint` input: `{ armGuard: true }` for an
 * organisation whose id-less reads ask the in-memory run store, otherwise nothing, so every other
 * completion's input is unchanged.
 *
 * Such a completion commits the token in Postgres and then reads its waiters, and that read also
 * asks the in-memory run store. If the store cannot answer, the token stays completed and no
 * waiter resumes, whether the waiter is an in-memory run or a Postgres run of that organisation.
 * The guard is armed before the commit, and the engine worker replays the read and the resume. The
 * caller's answer is unchanged. Decided on the flags in hand; in-memory reads only.
 */
export function completionGuard(organizationFlags: unknown): { armGuard?: true } {
  return memoryDbStoreRegistered() &&
    memoryDbOpensFor(organizationFlags, () => globalFlagsRegistry.current())
    ? { armGuard: true }
    : {};
}

/**
 * {@link completionGuard} for a caller that holds only the environment id. The organisation's
 * flags come from the control-plane resolver, the same lookup the run-store gate makes for the
 * waiter read, and only when the in-memory run store is registered. A failed lookup arms nothing.
 */
export async function completionGuardForEnvironment(
  environmentId: string
): Promise<{ armGuard?: true }> {
  if (!memoryDbStoreRegistered()) return {};
  try {
    const environment = await controlPlaneResolver.resolveAuthenticatedEnv(environmentId);
    return environment ? completionGuard(orgFlags(environment.organization)) : {};
  } catch {
    return {};
  }
}
