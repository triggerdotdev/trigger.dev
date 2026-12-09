import { postgresTest } from "@internal/testcontainers";
import type { PrismaClient } from "@trigger.dev/database";
import { describe, expect, it } from "vitest";
import {
  shouldShowMfaOnboardingStep,
  skipMfaOnboarding,
} from "~/services/mfa/mfaOnboarding.server";

describe("shouldShowMfaOnboardingStep", () => {
  // Catches: the optional step reappearing for a user who already set MFA up.
  it("is false once the user has MFA enabled", () => {
    expect(
      shouldShowMfaOnboardingStep({ mfaEnabledAt: new Date(), mfaOnboardingSkippedAt: null })
    ).toBe(false);
  });

  // Catches: the optional step reappearing for a user who already dismissed it.
  it("is false once the user has skipped it", () => {
    expect(
      shouldShowMfaOnboardingStep({ mfaEnabledAt: null, mfaOnboardingSkippedAt: new Date() })
    ).toBe(false);
  });

  // Catches: a brand new user never being offered the step at all.
  it("is true for a user who has neither set MFA up nor skipped it", () => {
    expect(shouldShowMfaOnboardingStep({ mfaEnabledAt: null, mfaOnboardingSkippedAt: null })).toBe(
      true
    );
  });
});

async function createUser(prisma: PrismaClient) {
  return prisma.user.create({
    data: {
      email: `mfa-onboarding-${Date.now()}-${Math.random()}@example.com`,
      authenticationMethod: "MAGIC_LINK",
    },
  });
}

describe("skipMfaOnboarding", () => {
  // Catches: skipping failing to persist, which would show the step again on the next request.
  postgresTest("records a skip time so the step stays settled", async ({ prisma }) => {
    const user = await createUser(prisma);
    expect(
      shouldShowMfaOnboardingStep({
        mfaEnabledAt: user.mfaEnabledAt,
        mfaOnboardingSkippedAt: user.mfaOnboardingSkippedAt,
      })
    ).toBe(true);

    await skipMfaOnboarding(user.id, prisma);

    const updated = await prisma.user.findFirstOrThrow({ where: { id: user.id } });
    expect(updated.mfaOnboardingSkippedAt).not.toBeNull();
    expect(shouldShowMfaOnboardingStep(updated)).toBe(false);
  });
});
