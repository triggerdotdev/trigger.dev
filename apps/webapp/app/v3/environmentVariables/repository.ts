import type { RuntimeEnvironmentType } from "@trigger.dev/database";
import { z } from "zod";
import type { AvailabilityCounts } from "./bulkAvailability";

export const EnvironmentVariableKey = z
  .string()
  .nonempty("Key is required")
  .regex(/^\w+$/, "Keys can only use alphanumeric characters and underscores");

const EnvironmentVariableUpdaterSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("user"),
    userId: z.string(),
  }),
  z.object({
    type: z.literal("integration"),
    integration: z.string(),
  }),
]);
export type EnvironmentVariableUpdater = z.infer<typeof EnvironmentVariableUpdaterSchema>;

const EnvironmentVariableAvailabilitySchema = z.object({ runs: z.boolean(), builds: z.boolean() });

export const CreateEnvironmentVariables = z.object({
  override: z.boolean(),
  createOnly: z.boolean().optional(),
  environmentIds: z.array(z.string()),
  isSecret: z.boolean().optional(),
  /** With `isSecret` unset: the kind of a new value that has no secret parent value. */
  newValueIsSecret: z.boolean().optional(),
  /** Set to store the values in Agent Vault, only sent as this policy allows. */
  vaultPolicy: z
    .object({ allowedHosts: z.array(z.string()), allowedHeaders: z.array(z.string()) })
    .optional(),
  parentEnvironmentId: z.string().optional(),
  /** Unset: an existing value keeps its setting, and a new one takes its Preview parent's, then both. */
  availability: EnvironmentVariableAvailabilitySchema.optional(),
  /** A new value's setting when `availability` is unset; wins over its Preview value's setting. */
  newValueAvailability: EnvironmentVariableAvailabilitySchema.optional(),
  variables: z.array(z.object({ key: EnvironmentVariableKey, value: z.string() })),
  lastUpdatedBy: EnvironmentVariableUpdaterSchema.optional(),
  /** Skips names that exist and builds cannot read, instead of writing them. */
  fromBuild: z.boolean().optional(),
});

export type CreateEnvironmentVariables = z.infer<typeof CreateEnvironmentVariables>;

export type CreateAuditOptions = {
  /** Marks each recorded event with `changes.imported: true`, e.g. for a CLI import or a sync. */
  imported?: boolean;
  /** Where imported variables came from, recorded as `changes.via`. */
  via?: "vercel";
};

/**
 * A write that didn't happen. `conflict` marks one that lost to another request changing the
 * same variable at the same time, so trying again can work.
 */
type Failure = {
  success: false;
  error: string;
  conflict?: true;
  /** Refused with `fromBuild` because builds cannot read the value. */
  hiddenFromBuilds?: true;
};

export const VALUE_NOT_FOUND_ERROR = "Environment variable value not found";
export const VARIABLE_NOT_FOUND_ERROR = "Environment variable not found";

export const HIDDEN_FROM_BUILDS_ERROR =
  "This variable is not available in builds, so a key that can only read build variables cannot change it.";

export type CreateResult =
  | {
      success: true;
      skippedKeys?: string[];
      writtenKeys?: string[];
    }
  | (Failure & {
      variableErrors?: { key: string; error: string }[];
      overlongKeys?: true;
    });

export const EditEnvironmentVariable = z.object({
  id: z.string(),
  values: z.array(
    z.object({
      environmentId: z.string(),
      value: z.string(),
    })
  ),
  availability: EnvironmentVariableAvailabilitySchema.optional(),
  lastUpdatedBy: EnvironmentVariableUpdaterSchema.optional(),
  /** Refuses the edit when builds cannot read the value. */
  fromBuild: z.boolean().optional(),
});
export type EditEnvironmentVariable = z.infer<typeof EditEnvironmentVariable>;

export const DeleteEnvironmentVariableValue = z.object({
  id: z.string(),
  environmentId: z.string(),
});
export type DeleteEnvironmentVariableValue = z.infer<typeof DeleteEnvironmentVariableValue>;

/** The most values one batch delete takes. */
export const DELETE_ENVIRONMENT_VARIABLE_VALUES_LIMIT = 100;

export const DeleteEnvironmentVariableValues = z
  .array(DeleteEnvironmentVariableValue)
  .min(1, "Select at least one value to delete.")
  .max(
    DELETE_ENVIRONMENT_VARIABLE_VALUES_LIMIT,
    `At most ${DELETE_ENVIRONMENT_VARIABLE_VALUES_LIMIT} values can be deleted at once.`
  );

export type DeleteValuesResult =
  | {
      success: true;
      /** The values that were there to delete. One that was already gone isn't listed. */
      deleted: Array<{ id: string; key: string; environmentId: string }>;
    }
  | Failure;

export const SetAvailabilityValues = z
  .array(DeleteEnvironmentVariableValue)
  .min(1, "Select at least one value.")
  .max(
    DELETE_ENVIRONMENT_VARIABLE_VALUES_LIMIT,
    `At most ${DELETE_ENVIRONMENT_VARIABLE_VALUES_LIMIT} values can be changed at once.`
  );

export type SetValuesAvailabilityResult = ({ success: true } & AvailabilityCounts) | Failure;

/** The most values one copy takes. */
export const COPY_ENVIRONMENT_VARIABLE_VALUES_LIMIT = 100;

export const CopyEnvironmentVariableValues = z.object({
  sourceEnvironmentId: z.string(),
  targetEnvironmentId: z.string(),
  variableIds: z
    .array(z.string())
    .min(1, "Select at least one value to copy.")
    .max(
      COPY_ENVIRONMENT_VARIABLE_VALUES_LIMIT,
      `At most ${COPY_ENVIRONMENT_VARIABLE_VALUES_LIMIT} values can be copied at once.`
    ),
  /** A new value's setting when the copy carries none; wins over its Preview value's setting. */
  newValueAvailability: EnvironmentVariableAvailabilitySchema.optional(),
  lastUpdatedBy: EnvironmentVariableUpdaterSchema.optional(),
});
export type CopyEnvironmentVariableValues = z.infer<typeof CopyEnvironmentVariableValues>;

export type CopyValuesResult =
  | {
      success: true;
      /** Each copied variable, and whether its value was new in the target. */
      copied: Array<{ id: string; key: string; created: boolean }>;
    }
  | Failure;

// Forms preserve explicit empty strings through their custom coercion.
// A missing field is still invalid.
export const EnvironmentVariableValue = z.string();

export const EditEnvironmentVariableValue = z.object({
  id: z.string(),
  environmentId: z.string(),
  value: EnvironmentVariableValue,
  setEmptyValue: z.literal("true").optional(),
  lastUpdatedBy: EnvironmentVariableUpdaterSchema.optional(),
});
export type EditEnvironmentVariableValue = z.infer<typeof EditEnvironmentVariableValue>;

export type Result =
  | {
      success: true;
    }
  | Failure;

export type ProjectEnvironmentVariable = {
  key: string;
  values: {
    value: string;
    environment: {
      id: string;
      type: RuntimeEnvironmentType;
    };
  }[];
};

export type EnvironmentVariable = {
  key: string;
  value: string;
};

export type EnvironmentVariableWithSecret = EnvironmentVariable & {
  isSecret: boolean;
  isSecretProxy?: boolean;
  availability: z.infer<typeof EnvironmentVariableAvailabilitySchema>;
};

export interface Repository {
  create(
    projectId: string,
    options: CreateEnvironmentVariables,
    audit?: CreateAuditOptions
  ): Promise<CreateResult>;
  edit(projectId: string, options: EditEnvironmentVariable): Promise<Result>;
  editValue(projectId: string, options: EditEnvironmentVariableValue): Promise<Result>;
  getProject(projectId: string): Promise<ProjectEnvironmentVariable[]>;
  /**
   * Fetch and decrypt only the given env var values (for dashboard display of non-secret rows).
   * Map keys are `${environmentId}:${variableKey}`.
   */
  getVariableValuesForKeys(
    projectId: string,
    items: Array<{ environmentId: string; key: string }>
  ): Promise<Map<string, string>>;
  /**
   * Get the environment variables for a given environment. Secret and Secret Proxy values are
   * redacted and never decrypted.
   */
  getEnvironmentWithRedactedSecrets(
    projectId: string,
    environmentId: string
  ): Promise<EnvironmentVariableWithSecret[]>;
  /**
   * Get the environment variables for a given environment
   */
  getEnvironment(projectId: string, environmentId: string): Promise<EnvironmentVariable[]>;
  /**
   * Return all env vars, including secret variables with values. Should only be used for executing tasks.
   */
  getEnvironmentVariables(
    projectId: string,
    environmentId: string,
    parentEnvironmentId?: string,
    options?: { readFromReplica?: boolean }
  ): Promise<EnvironmentVariable[]>;
  deleteValue(
    projectId: string,
    options: DeleteEnvironmentVariableValue,
    deleteOptions?: { fromBuild?: boolean }
  ): Promise<Result>;
  deleteValues(
    projectId: string,
    values: DeleteEnvironmentVariableValue[],
    deleteOptions?: { fromBuild?: boolean }
  ): Promise<DeleteValuesResult>;
  copyValues(projectId: string, options: CopyEnvironmentVariableValues): Promise<CopyValuesResult>;
}
