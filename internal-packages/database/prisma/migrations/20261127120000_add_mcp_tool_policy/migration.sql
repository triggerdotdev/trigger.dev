DO $$
BEGIN
    CREATE TYPE "public"."McpConfirmationMode" AS ENUM ('ASK', 'SKIP');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "public"."McpToolPolicy" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "toolName" TEXT NOT NULL,
    "mode" "public"."McpConfirmationMode" NOT NULL,
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "McpToolPolicy_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "McpToolPolicy_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "public"."Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "McpToolPolicy_updatedById_fkey" FOREIGN KEY ("updatedById") REFERENCES "public"."User"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "McpToolPolicy_organizationId_toolName_key" ON "public"."McpToolPolicy"("organizationId", "toolName");

CREATE INDEX IF NOT EXISTS "McpToolPolicy_updatedById_idx" ON "public"."McpToolPolicy"("updatedById");
