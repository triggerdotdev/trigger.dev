import { prisma, type PrismaClientOrTransaction } from "~/db.server";

/**
 * True when the optional "secure your account" onboarding step should still be shown: the user
 * hasn't set MFA up and hasn't dismissed the step before. Once either is true, it's settled for
 * good — this never re-prompts someone who already made a choice.
 */
export function shouldShowMfaOnboardingStep(user: {
  mfaEnabledAt: Date | null;
  mfaOnboardingSkippedAt: Date | null;
}): boolean {
  return !user.mfaEnabledAt && !user.mfaOnboardingSkippedAt;
}

/** Records that the user dismissed the optional onboarding step, so it won't show again. */
export async function skipMfaOnboarding(
  userId: string,
  client: PrismaClientOrTransaction = prisma
): Promise<void> {
  await client.user.update({
    where: { id: userId },
    data: { mfaOnboardingSkippedAt: new Date() },
  });
}
