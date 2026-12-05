-- Fail fast instead of queueing behind a long txn/VACUUM for the ACCESS EXCLUSIVE lock.
SET lock_timeout = '5s';

-- AlterTable
ALTER TABLE "public"."api_keys" ADD COLUMN IF NOT EXISTS "quarantined_at" TIMESTAMP(3);
ALTER TABLE "public"."api_keys" ADD COLUMN IF NOT EXISTS "quarantine_expires_at" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "public"."RevokedApiKey" ADD COLUMN IF NOT EXISTS "quarantinedAt" TIMESTAMP(3);
