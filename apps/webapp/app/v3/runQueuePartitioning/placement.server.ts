import { logger } from "~/services/logger.server";
import { FEATURE_FLAG } from "~/v3/featureFlags";
import { globalFlagsRegistry } from "~/v3/globalFlagsRegistry.server";
import { RunQueuePlacementService, type PartitionFenceWriter } from "./placement";

// Until routing (TRI-17204) adds the partition list, every process is configured with
// partition 0 only. A pin naming another partition falls back to partition 0 before any fence
// is written, so this writer is never reached.
const fenceWriterNeedsRouting: PartitionFenceWriter = {
  async placeNewEnvironment({ partition }) {
    throw new Error(
      `Cannot write run-queue fences for partition ${partition}: no partitions are configured yet`
    );
  },
};

// How long environment creation waits for the first global-flag load after a process starts.
// Pins are read only at creation, so skipping them would leave the environment on partition 0.
const FLAGS_READY_MAX_WAIT_MS = 2_000;

async function globalFlagsReady() {
  const registry = globalFlagsRegistry;
  if (registry.isLoaded) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<true>((resolve) => {
    timer = setTimeout(() => resolve(true), FLAGS_READY_MAX_WAIT_MS);
  });
  const outcome = await Promise.race([registry.isReady.then(() => false), timedOut]);
  clearTimeout(timer);
  if (outcome) {
    logger.warn("Global flags not loaded; run-queue placement reads them as off", {
      waitedMs: FLAGS_READY_MAX_WAIT_MS,
    });
  }
}

export const runQueuePlacement = new RunQueuePlacementService({
  configuredPartitions: [0],
  fenceWriter: fenceWriterNeedsRouting,
  // A global flag, so placement can be switched off without a deploy. Read from the in-memory flag
  // snapshot, so it adds no query. Creation waits briefly for the first snapshot (`ready`).
  enabled: () => globalFlagsRegistry.current()?.[FEATURE_FLAG.runQueuePlacementEnabled] === true,
  ready: globalFlagsReady,
  onPinRejected: (rejected) => {
    // Expected until a partition is opened for pins, so not an error.
    logger.warn("Run-queue pin names an unconfigured partition; placed on partition 0", rejected);
  },
});
