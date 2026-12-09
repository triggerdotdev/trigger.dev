CREATE INDEX CONCURRENTLY IF NOT EXISTS "EnvironmentVariableValue_notInRuns_environmentId_idx" ON "EnvironmentVariableValue" ("environmentId") WHERE "availableInRuns" = false;
