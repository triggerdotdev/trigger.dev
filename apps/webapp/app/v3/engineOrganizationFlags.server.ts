import { $replica } from "~/db.server";
import { env } from "~/env.server";
import { logger } from "~/services/logger.server";
import { singleton } from "~/utils/singleton";
import { globalFlagsRegistry } from "./globalFlagsRegistry.server";
import { createCheckpointStoreEnabledResolver } from "./utils/checkpointStoreEnabled.server";
import {
  createOrganizationFlagsReader,
  isOrganizationFlagsGraceTooShort,
} from "./utils/organizationFlags.server";
import {
  createWaitpointStoreEnabledResolver,
  createWaitpointStoreMayHaveMarkedRunsResolver,
} from "./utils/waitpointStoreEnabled.server";

/** One cached replica read of an organization's flags, shared by the engine's store flags. */
export const readEngineOrganizationFlags = singleton("engineOrganizationFlags", () => {
  if (
    isOrganizationFlagsGraceTooShort({
      graceMs: env.RUN_ENGINE_STORE_FLAGS_GRACE_MS,
      cacheTtlMs: env.RUN_ENGINE_ORG_FLAGS_CACHE_MS,
      globalFlagsReloadIntervalMs: env.GLOBAL_FLAGS_RELOAD_INTERVAL_MS,
    })
  ) {
    logger.warn(
      "RUN_ENGINE_STORE_FLAGS_GRACE_MS does not exceed RUN_ENGINE_ORG_FLAGS_CACHE_MS plus " +
        "GLOBAL_FLAGS_RELOAD_INTERVAL_MS; processes can disagree about the waitpoint and " +
        "checkpoint store flags right after a change",
      {
        RUN_ENGINE_STORE_FLAGS_GRACE_MS: env.RUN_ENGINE_STORE_FLAGS_GRACE_MS,
        RUN_ENGINE_ORG_FLAGS_CACHE_MS: env.RUN_ENGINE_ORG_FLAGS_CACHE_MS,
        GLOBAL_FLAGS_RELOAD_INTERVAL_MS: env.GLOBAL_FLAGS_RELOAD_INTERVAL_MS,
      }
    );
  }
  return createOrganizationFlagsReader({
    prisma: $replica,
    ttlMs: env.RUN_ENGINE_ORG_FLAGS_CACHE_MS,
    maxEntries: env.RUN_ENGINE_ORG_FLAGS_CACHE_MAX_ENTRIES,
  });
});

export const waitpointStoreEnabled = singleton("engineWaitpointStoreEnabled", () =>
  createWaitpointStoreEnabledResolver(
    () => globalFlagsRegistry.current(),
    readEngineOrganizationFlags,
    env.RUN_ENGINE_STORE_FLAGS_GRACE_MS
  )
);

export const waitpointStoreMayHaveMarkedRuns = singleton(
  "engineWaitpointStoreMayHaveMarkedRuns",
  () =>
    createWaitpointStoreMayHaveMarkedRunsResolver(
      () => globalFlagsRegistry.current(),
      readEngineOrganizationFlags
    )
);

export const checkpointStoreEnabled = singleton("engineCheckpointStoreEnabled", () =>
  createCheckpointStoreEnabledResolver(
    () => globalFlagsRegistry.current(),
    readEngineOrganizationFlags,
    env.RUN_ENGINE_STORE_FLAGS_GRACE_MS
  )
);
