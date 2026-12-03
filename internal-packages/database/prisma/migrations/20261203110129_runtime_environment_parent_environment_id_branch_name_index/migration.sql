-- CreateIndex: look up a preview branch by its parent environment and branch name
CREATE INDEX CONCURRENTLY IF NOT EXISTS "RuntimeEnvironment_parentEnvironmentId_branchName_idx" ON "RuntimeEnvironment"("parentEnvironmentId", "branchName");
