import type { RedisClient } from "@internal/redis";
import type { Logger } from "@trigger.dev/core/logger";
import type { ReadClient, RunStore } from "../types.js";
import type { ActiveRunScriptRunner } from "./scriptRunner.js";

/** Every operation of the interface; `primaryReadClient` is the class's own getter. */
export type RunStoreOperations = Omit<RunStore, "primaryReadClient">;

/** What every operation module of the active run store is built from. */
export type ActiveRunStoreContext = {
  client: RedisClient;
  runner: ActiveRunScriptRunner;
  primaryReadClient: ReadClient;
  logger: Logger;
};
