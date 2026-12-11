// PURE module: no env, no clock, no database, so tests can drive it directly.
//
// Run-queue partition pins live in the org feature-flag blob, like the run-ops mint-shard pins
// (see runOpsMigration/mintShardAssignment.ts). A pin is a request: it decides where a NEW
// environment is placed. Existing environments only change partition through the mover.

import { FEATURE_FLAG } from "~/v3/featureFlags";

// Flag keys, read from the org override blob only. Their schemas in featureFlags.ts reject a bad
// value at write.
export const RUN_QUEUE_PARTITION_FLAG = FEATURE_FLAG.runQueuePartition;
export const RUN_QUEUE_PARTITION_ENV_PINS_FLAG = FEATURE_FLAG.runQueuePartitionEnvPins;

export type PartitionPin = { partition: number; reason: "ENV_PIN" | "ORG_PIN" };

export type PinnableEnvironment = {
  id: string;
  // A branch with no pin of its own follows its parent's pin.
  parentEnvironmentId?: string | null;
};

function isValidPartition(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

// The env-pin blob is a JSON string mapping environment ids (internal cuids) to partitions.
// An unparseable blob, or an invalid value for an environment, gives no env pin, and the org pin
// decides.
function readEnvPins(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== "string") return undefined;
  try {
    return asRecord(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

/**
 * Env pin, then (for a branch) the parent's env pin, then the org pin. Undefined means no pin,
 * which places the environment on partition 0, today's node.
 */
export function resolvePartitionPin(
  orgFeatureFlags: unknown,
  environment: PinnableEnvironment
): PartitionPin | undefined {
  const flags = asRecord(orgFeatureFlags);
  if (!flags) return undefined;

  const envPins = readEnvPins(flags[RUN_QUEUE_PARTITION_ENV_PINS_FLAG]);
  if (envPins) {
    for (const id of [environment.id, environment.parentEnvironmentId]) {
      if (!id) continue;
      const pin = envPins[id];
      if (isValidPartition(pin)) return { partition: pin, reason: "ENV_PIN" };
    }
  }

  const orgPin = flags[RUN_QUEUE_PARTITION_FLAG];
  if (isValidPartition(orgPin)) return { partition: orgPin, reason: "ORG_PIN" };

  return undefined;
}
