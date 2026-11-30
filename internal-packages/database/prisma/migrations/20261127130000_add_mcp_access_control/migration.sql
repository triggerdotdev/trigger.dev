CREATE TABLE IF NOT EXISTS "public"."McpOrganizationPolicy" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "allowMcp" BOOLEAN NOT NULL DEFAULT true,
    "allowConnections" BOOLEAN NOT NULL DEFAULT true,
    "allowPersonalTokens" BOOLEAN NOT NULL DEFAULT true,
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "McpOrganizationPolicy_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "McpOrganizationPolicy_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "public"."Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "McpOrganizationPolicy_updatedById_fkey" FOREIGN KEY ("updatedById") REFERENCES "public"."User"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "McpOrganizationPolicy_organizationId_key" ON "public"."McpOrganizationPolicy"("organizationId");

CREATE INDEX IF NOT EXISTS "McpOrganizationPolicy_updatedById_idx" ON "public"."McpOrganizationPolicy"("updatedById");

DO $$
BEGIN
    CREATE TYPE "public"."McpClientBlockScope" AS ENUM ('CONNECTION', 'ORGANIZATION_CLIENT');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "public"."McpClientBlock" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "scope" "public"."McpClientBlockScope" NOT NULL,
    "userId" TEXT,
    "oauthClientId" TEXT NOT NULL,
    "scopeKey" TEXT NOT NULL,
    "blockedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "McpClientBlock_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "McpClientBlock_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "public"."Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "McpClientBlock_userId_fkey" FOREIGN KEY ("userId") REFERENCES "public"."User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "McpClientBlock_oauthClientId_fkey" FOREIGN KEY ("oauthClientId") REFERENCES "public"."OAuthClient"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "McpClientBlock_blockedById_fkey" FOREIGN KEY ("blockedById") REFERENCES "public"."User"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

DO $$
BEGIN
    ALTER TABLE "public"."McpClientBlock" ADD CONSTRAINT "McpClientBlock_scope_check" CHECK (
        ("scope" = 'CONNECTION' AND "userId" IS NOT NULL AND "scopeKey" = "userId")
        OR ("scope" = 'ORGANIZATION_CLIENT' AND "userId" IS NULL AND "scopeKey" = '*')
    );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS "McpClientBlock_organizationId_oauthClientId_scopeKey_key" ON "public"."McpClientBlock"("organizationId", "oauthClientId", "scopeKey");

CREATE INDEX IF NOT EXISTS "McpClientBlock_userId_idx" ON "public"."McpClientBlock"("userId");

CREATE INDEX IF NOT EXISTS "McpClientBlock_oauthClientId_idx" ON "public"."McpClientBlock"("oauthClientId");

CREATE INDEX IF NOT EXISTS "McpClientBlock_blockedById_idx" ON "public"."McpClientBlock"("blockedById");
