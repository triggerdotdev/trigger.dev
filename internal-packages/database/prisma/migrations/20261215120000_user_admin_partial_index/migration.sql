-- Partial index for the platform admins count, which otherwise scans every User row.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "User_admin_idx" ON "User"("id") WHERE "admin" = true;
