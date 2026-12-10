-- The archive table: one row per completed run, partitioned by range of "deleteAt" so a whole day
-- can be dropped. Its columns are today's run columns plus "deleteAt" and "changeSequence". It has
-- no partition yet and no default partition, no foreign key, and full replica identity.

-- CreateEnum
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE t.typname = 'RuntimeEnvironmentType' AND n.nspname = 'public'
  ) THEN
    CREATE TYPE "public"."RuntimeEnvironmentType" AS ENUM ('PRODUCTION', 'STAGING', 'DEVELOPMENT', 'PREVIEW');
  END IF;
END $$;

-- CreateEnum
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE t.typname = 'TaskRunStatus' AND n.nspname = 'public'
  ) THEN
    CREATE TYPE "public"."TaskRunStatus" AS ENUM ('DELAYED', 'PENDING', 'PENDING_VERSION', 'WAITING_FOR_DEPLOY', 'DEQUEUED', 'EXECUTING', 'WAITING_TO_RESUME', 'RETRYING_AFTER_FAILURE', 'PAUSED', 'CANCELED', 'INTERRUPTED', 'COMPLETED_SUCCESSFULLY', 'COMPLETED_WITH_ERRORS', 'SYSTEM_FAILURE', 'CRASHED', 'EXPIRED', 'TIMED_OUT');
  END IF;
END $$;

-- CreateEnum
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE t.typname = 'RunEngineVersion' AND n.nspname = 'public'
  ) THEN
    CREATE TYPE "public"."RunEngineVersion" AS ENUM ('V1', 'V2');
  END IF;
END $$;

-- CreateTable
CREATE TABLE IF NOT EXISTS "public"."TaskRunArchive" (
    "id" TEXT NOT NULL,
    "number" INTEGER NOT NULL DEFAULT 0,
    "friendlyId" TEXT NOT NULL,
    "engine" "public"."RunEngineVersion" NOT NULL DEFAULT 'V1',
    "status" "public"."TaskRunStatus" NOT NULL DEFAULT 'PENDING',
    "statusReason" TEXT,
    "idempotencyKey" TEXT,
    "idempotencyKeyExpiresAt" TIMESTAMP(3),
    "idempotencyKeyOptions" JSONB,
    "debounce" JSONB,
    "taskIdentifier" TEXT NOT NULL,
    "isTest" BOOLEAN NOT NULL DEFAULT false,
    "payload" TEXT NOT NULL,
    "payloadType" TEXT NOT NULL DEFAULT 'application/json',
    "context" JSONB,
    "traceContext" JSONB,
    "traceId" TEXT NOT NULL,
    "spanId" TEXT NOT NULL,
    "runtimeEnvironmentId" TEXT NOT NULL,
    "environmentType" "public"."RuntimeEnvironmentType",
    "projectId" TEXT NOT NULL,
    "organizationId" TEXT,
    "queue" TEXT NOT NULL,
    "lockedQueueId" TEXT,
    "masterQueue" TEXT NOT NULL DEFAULT 'main',
    "region" TEXT,
    "secondaryMasterQueue" TEXT,
    "attemptNumber" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "runTags" TEXT[],
    "taskVersion" TEXT,
    "sdkVersion" TEXT,
    "cliVersion" TEXT,
    "startedAt" TIMESTAMP(3),
    "executedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "machinePreset" TEXT,
    "usageDurationMs" INTEGER NOT NULL DEFAULT 0,
    "costInCents" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "baseCostInCents" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "lockedAt" TIMESTAMP(3),
    "lockedById" TEXT,
    "lockedToVersionId" TEXT,
    "priorityMs" INTEGER NOT NULL DEFAULT 0,
    "concurrencyKey" TEXT,
    "delayUntil" TIMESTAMP(3),
    "queuedAt" TIMESTAMP(3),
    "ttl" TEXT,
    "expiredAt" TIMESTAMP(3),
    "maxAttempts" INTEGER,
    "lockedRetryConfig" JSONB,
    "oneTimeUseToken" TEXT,
    "taskEventStore" TEXT NOT NULL DEFAULT 'taskEvent',
    "queueTimestamp" TIMESTAMP(3),
    "scheduleInstanceId" TEXT,
    "scheduleId" TEXT,
    "bulkActionGroupIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "logsDeletedAt" TIMESTAMP(3),
    "replayedFromTaskRunFriendlyId" TEXT,
    "rootTaskRunId" TEXT,
    "parentTaskRunId" TEXT,
    "parentTaskRunAttemptId" TEXT,
    "batchId" TEXT,
    "resumeParentOnCompletion" BOOLEAN NOT NULL DEFAULT false,
    "depth" INTEGER NOT NULL DEFAULT 0,
    "parentSpanId" TEXT,
    "runChainState" JSONB,
    "seedMetadata" TEXT,
    "seedMetadataType" TEXT NOT NULL DEFAULT 'application/json',
    "metadata" TEXT,
    "metadataType" TEXT NOT NULL DEFAULT 'application/json',
    "metadataVersion" INTEGER NOT NULL DEFAULT 1,
    "annotations" JSONB,
    "isWarmStart" BOOLEAN,
    "output" TEXT,
    "outputType" TEXT NOT NULL DEFAULT 'application/json',
    "error" JSONB,
    "planType" TEXT,
    "maxDurationInSeconds" INTEGER,
    "realtimeStreamsVersion" TEXT NOT NULL DEFAULT 'v1',
    "realtimeStreams" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "streamBasinName" TEXT,
    "gates" JSONB,
    "deleteAt" TIMESTAMP(3) NOT NULL,
    "changeSequence" BIGINT NOT NULL,

    CONSTRAINT "TaskRunArchive_pkey" PRIMARY KEY ("id", "deleteAt")
) PARTITION BY RANGE ("deleteAt");

-- CreateIndex. Every index of today's run table, built on the parent so each partition inherits it.
-- Postgres allows 63 bytes in a name, so the idempotency-key index takes the name Prisma gives it.
CREATE UNIQUE INDEX IF NOT EXISTS "TaskRunArchive_friendlyId_deleteAt_key" ON "public"."TaskRunArchive"("friendlyId", "deleteAt");
CREATE INDEX IF NOT EXISTS "TaskRunArchive_runtimeEnvironmentId_taskIdentifier_idempote_idx" ON "public"."TaskRunArchive"("runtimeEnvironmentId", "taskIdentifier", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "TaskRunArchive_parentTaskRunId_idx" ON "public"."TaskRunArchive"("parentTaskRunId");
CREATE INDEX IF NOT EXISTS "TaskRunArchive_spanId_idx" ON "public"."TaskRunArchive"("spanId");
CREATE INDEX IF NOT EXISTS "TaskRunArchive_parentSpanId_idx" ON "public"."TaskRunArchive"("parentSpanId");
CREATE INDEX IF NOT EXISTS "TaskRunArchive_runTags_idx" ON "public"."TaskRunArchive" USING GIN ("runTags" array_ops);
CREATE INDEX IF NOT EXISTS "TaskRunArchive_runtimeEnvironmentId_batchId_idx" ON "public"."TaskRunArchive"("runtimeEnvironmentId", "batchId");
CREATE INDEX IF NOT EXISTS "TaskRunArchive_runtimeEnvironmentId_createdAt_idx" ON "public"."TaskRunArchive"("runtimeEnvironmentId", "createdAt" DESC);
CREATE INDEX IF NOT EXISTS "TaskRunArchive_createdAt_idx" ON "public"."TaskRunArchive" USING BRIN ("createdAt");

-- An update in the change stream carries the whole old row. A partitioned parent's setting does
-- not pass to its partitions, so each partition sets it again when it is created.
ALTER TABLE "public"."TaskRunArchive" REPLICA IDENTITY FULL;
