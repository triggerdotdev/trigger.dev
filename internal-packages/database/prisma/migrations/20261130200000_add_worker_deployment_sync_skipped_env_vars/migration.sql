-- Fail fast instead of queueing behind a long txn/VACUUM for the ACCESS EXCLUSIVE lock.
SET lock_timeout = '5s';

ALTER TABLE "public"."WorkerDeployment"
  ADD COLUMN IF NOT EXISTS "syncSkippedEnvVars" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

RESET lock_timeout;
