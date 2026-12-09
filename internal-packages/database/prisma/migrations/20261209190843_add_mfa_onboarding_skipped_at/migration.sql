-- AlterTable
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "mfaOnboardingSkippedAt" TIMESTAMP(3);
