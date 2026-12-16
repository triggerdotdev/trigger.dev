// Kept free of server imports so it can be tested on its own.
import type { AdminAuditActor } from "@trigger.dev/plugins";

/**
 * The audit actor of a session request: the real signed-in user. `isAdmin` is their own
 * `User.admin`, so a grant holder never reads as an admin, and `staffGrantId` names the grant that
 * allowed the request.
 */
export function sessionActor(input: {
  userId: string;
  user: { email: string; admin: boolean } | null;
  impersonatedUserId?: string;
  staffGrantId?: string;
}): AdminAuditActor {
  return {
    kind: "user_session",
    userId: input.userId,
    email: input.user?.email,
    isAdmin: input.user?.admin ?? false,
    impersonatedUserId: input.impersonatedUserId,
    ...(input.staffGrantId && { staffGrantId: input.staffGrantId }),
  };
}
