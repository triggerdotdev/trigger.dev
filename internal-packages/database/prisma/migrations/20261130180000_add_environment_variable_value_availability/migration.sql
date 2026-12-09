-- Fail fast instead of queueing behind a long txn/VACUUM for the ACCESS EXCLUSIVE lock.
SET lock_timeout = '5s';

ALTER TABLE "public"."EnvironmentVariableValue"
  ADD COLUMN IF NOT EXISTS "availableInRuns" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS "availableInBuilds" BOOLEAN NOT NULL DEFAULT true;

-- NOT VALID: enforced on writes without scanning the table; existing rows are all true.
DO $$
BEGIN
    ALTER TABLE "public"."EnvironmentVariableValue"
      ADD CONSTRAINT "EnvironmentVariableValue_available_somewhere_check"
      CHECK ("availableInRuns" OR "availableInBuilds") NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

RESET lock_timeout;
