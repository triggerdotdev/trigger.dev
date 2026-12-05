import type { PrismaClient } from "@trigger.dev/database";
import type { SealedIdCodec } from "./publicTokenSubject.js";

/**
 * The scoped API key a public JWT names in `key`, sealed so the raw id never appears in the token.
 * Tokens minted for an `sk_` key carry it, so revoking or quarantining the key ends them: they
 * are signed with the environment's root key, which the leak doesn't touch. `undefined` when the
 * token names no key; `id` is undefined when the claim doesn't open with `codec`, which callers
 * treat as ended.
 */
export function sourceApiKeyClaim(
  payload: Record<string, unknown>,
  codec: SealedIdCodec | undefined
): { sealed: string; id: string | undefined } | undefined {
  const sealed = payload.key;
  if (typeof sealed !== "string" || sealed.length === 0) return undefined;
  return { sealed, id: codec?.decode(sealed) };
}

/**
 * Whether the key a public token names may still be used. Read on every use, with no cache, so
 * revoking or quarantining the key ends its tokens on their next request: one primary-key read,
 * paid only by tokens that carry the claim. Pass the replica. A missing row counts as ended.
 * Quarantined counts as ended too: a quarantined key may only trigger, and these tokens read.
 */
export async function isSourceApiKeyActive(
  db: Pick<PrismaClient, "apiKey">,
  id: string,
  now = new Date()
): Promise<boolean> {
  const key = await db.apiKey.findUnique({
    where: { id },
    select: { revokedAt: true, expiresAt: true, quarantinedAt: true },
  });
  return (
    !!key &&
    key.revokedAt === null &&
    key.quarantinedAt === null &&
    (key.expiresAt === null || key.expiresAt > now)
  );
}
