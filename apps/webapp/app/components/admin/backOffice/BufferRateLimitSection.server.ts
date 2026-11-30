import { prisma } from "~/db.server";
import { logger } from "~/services/logger.server";
import { defaultBufferRateLimitConfig } from "~/v3/buffer/bufferRateLimit.server";
import { controlPlaneResolver } from "~/v3/runOpsMigration/controlPlaneResolver.server";
import { BUFFER_RATE_LIMIT_INTENT } from "./BufferRateLimitSection";
import {
  handleRateLimitAction,
  resolveEffectiveRateLimit,
  type RateLimitActionResult,
  type RateLimitDomain,
} from "./RateLimitSection.server";
import type { EffectiveRateLimit } from "./RateLimitSection";

const bufferRateLimitDomain: RateLimitDomain = {
  intent: BUFFER_RATE_LIMIT_INTENT,
  systemDefault: defaultBufferRateLimitConfig,
  apply: async (orgId, next, adminUserId) => {
    const existing = await prisma.organization.findFirst({
      where: { id: orgId },
      select: { bufferRateLimitConfig: true },
    });
    if (!existing) {
      throw new Response(null, { status: 404 });
    }
    await prisma.organization.update({
      where: { id: orgId },
      data: { bufferRateLimitConfig: next as any },
    });
    // bufferRateLimitConfig is embedded in every env of the org; drop all its cached env rows.
    controlPlaneResolver.invalidateOrganization(orgId);
    logger.info("admin.backOffice.bufferRateLimit", {
      adminUserId,
      orgId,
      previous: existing.bufferRateLimitConfig,
      next,
    });
  },
};

export function resolveEffectiveBufferRateLimit(override: unknown): EffectiveRateLimit {
  return resolveEffectiveRateLimit(override, bufferRateLimitDomain);
}

export function handleBufferRateLimitAction(
  formData: FormData,
  orgId: string,
  adminUserId: string
): Promise<RateLimitActionResult> {
  return handleRateLimitAction(formData, orgId, adminUserId, bufferRateLimitDomain);
}
