DO $$
BEGIN
    CREATE TYPE "public"."RunQueuePlacementState" AS ENUM ('PLACING', 'STABLE', 'MOVING', 'RETIRED');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
    CREATE TYPE "public"."RunQueuePlacementReason" AS ENUM ('ENV_PIN', 'ORG_PIN', 'REBALANCE', 'DEFAULT_RULE');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "public"."RunQueuePlacement" (
    "environmentId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "partition" INTEGER NOT NULL,
    "epoch" INTEGER NOT NULL DEFAULT 1,
    "state" "public"."RunQueuePlacementState" NOT NULL,
    "reason" "public"."RunQueuePlacementReason" NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "RunQueuePlacement_pkey" PRIMARY KEY ("environmentId")
);

CREATE INDEX IF NOT EXISTS "RunQueuePlacement_updatedAt_idx" ON "public"."RunQueuePlacement"("updatedAt");
