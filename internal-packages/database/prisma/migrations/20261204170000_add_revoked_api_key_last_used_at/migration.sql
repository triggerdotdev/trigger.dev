-- Fail fast instead of queueing behind a long txn/VACUUM for the ACCESS EXCLUSIVE lock.
SET lock_timeout = '5s';

-- AlterTable
ALTER TABLE "public"."RevokedApiKey" ADD COLUMN IF NOT EXISTS "lastUsedAt" TIMESTAMP(3);
