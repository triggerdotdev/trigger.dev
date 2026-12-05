import type { PrismaClient } from "@trigger.dev/database";
import type { RbacSubject } from "@trigger.dev/plugins";
import { prisma } from "~/db.server";
import { logger } from "./logger.server";

// A quarantined key was leaked: until its deadline it may only trigger tasks. Every route that
// refuses it says the same thing, so the owner knows what to do and a thief learns nothing more.

/** What a quarantined key is told on a route it can't use: what to do, not why. */
function quarantinedApiKeyMessage(expiresAt: Date): string {
  return `This API key can only trigger tasks until ${expiresAt.toISOString()}. See the security notice on your API keys page.`;
}

/** Logs a quarantined key's refusal and returns its message. */
export function refuseQuarantinedApiKey(
  apiKeyId: string,
  expiresAt: Date,
  request: Request | undefined
): string {
  logger.info("Quarantined API key refused", {
    apiKeyId,
    route: request ? new URL(request.url).pathname : undefined,
  });
  return quarantinedApiKeyMessage(expiresAt);
}

/** The refusal for a quarantined API key subject, or undefined for any other subject. */
export function quarantinedSubjectRefusal(
  subject: RbacSubject | undefined,
  request: Request
): string | undefined {
  if (subject?.type !== "apiKey" || !subject.quarantineExpiresAt) return undefined;
  return refuseQuarantinedApiKey(subject.apiKeyId, subject.quarantineExpiresAt, request);
}

/**
 * Records that a quarantined previous root key was used, so the API keys page can show whether
 * anything still uses it. At most one write a minute per key, and only on this rare path: the
 * normal auth path never writes.
 */
export async function recordQuarantinedRootKeyUse(
  revokedApiKeyId: string,
  prismaClient: PrismaClient = prisma
): Promise<void> {
  const now = new Date();
  try {
    await prismaClient.revokedApiKey.updateMany({
      where: {
        id: revokedApiKeyId,
        OR: [{ lastUsedAt: null }, { lastUsedAt: { lt: new Date(now.getTime() - 60_000) } }],
      },
      data: { lastUsedAt: now },
    });
  } catch (error) {
    // Authentication must not fail because the last-used time couldn't be written.
    logger.warn("Recording a quarantined root key's use failed", { revokedApiKeyId, error });
  }
}
