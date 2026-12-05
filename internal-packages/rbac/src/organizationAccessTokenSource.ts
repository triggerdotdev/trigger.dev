import type { PrismaClient } from "@trigger.dev/database";
import type { SealedIdCodec } from "./publicTokenSubject.js";

/** The sealed source organization access token (`act.oat`) a public JWT names, if any. */
export function sourceOrganizationAccessTokenClaim(
  payload: Record<string, unknown>
): string | undefined {
  const act = payload.act as { oat?: unknown } | undefined;
  return typeof act?.oat === "string" ? act.oat : undefined;
}

/**
 * Whether a public JWT's source organization access token (`act.oat`, sealed) can still be used.
 * A token that names none (anything not exchanged from an organization access token) has nothing
 * to check. A claim that doesn't open with `codec`, or a token that's missing, revoked or expired,
 * isn't active. Reads `db` on every call, and `primary` only when `db` has no row yet.
 */
export async function isSourceOrganizationAccessTokenActive(
  payload: Record<string, unknown>,
  codec: SealedIdCodec | undefined,
  db: Pick<PrismaClient, "organizationAccessToken">,
  now: Date = new Date(),
  primary?: Pick<PrismaClient, "organizationAccessToken">
): Promise<boolean> {
  const act = payload.act as { oat?: unknown } | undefined;
  if (act?.oat === undefined) return true;
  if (typeof act.oat !== "string") return false;

  const tokenId = codec?.decode(act.oat);
  if (!tokenId) return false;

  const lookup = { where: { id: tokenId }, select: { revokedAt: true, expiresAt: true } } as const;
  const token =
    (await db.organizationAccessToken.findFirst(lookup)) ??
    (await primary?.organizationAccessToken.findFirst(lookup)) ??
    null;
  return (
    token !== null &&
    token.revokedAt === null &&
    (token.expiresAt === null || token.expiresAt >= now)
  );
}
