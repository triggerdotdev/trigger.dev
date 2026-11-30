-- AlterEnum
-- Standalone enum-only migration: the new value is committed before any code references it.
ALTER TYPE "public"."TaskTriggerSource" ADD VALUE IF NOT EXISTS 'BUFFERED';
