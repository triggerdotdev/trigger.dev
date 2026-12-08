import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { ActiveRunRepairSweeper } from "@internal/run-store";
import { env } from "~/env.server";
import { logger } from "~/services/logger.server";
import { signalsEmitter } from "~/services/signals.server";
import { memoryDbRunStoreConnection } from "./memoryDbRunStore.server";

declare global {
  // eslint-disable-next-line no-var
  var __activeRunRepairShutdownRegistered__: boolean | undefined;
}

type ActiveRunRepairConnection = NonNullable<ReturnType<typeof memoryDbRunStoreConnection>>;

// Outlives the gap between ticks so the holder keeps the lease, and bounds takeover after a crash.
const MIN_LEASE_TTL_MS = 60_000;
// How long shutdown waits for the lease release before giving up (the lease then expires on its TTL).
const RELEASE_TIMEOUT_MS = 2_000;

/**
 * Bootstraps the MemoryDB run store's repair reader: drives `ActiveRunRepairSweeper` over every
 * unsettled stream, so a run whose span entries a create did not write gets them without run
 * activity. A copy of `initSnapshotRecoveryWorker`, on the processes its role setting picks and at
 * its interval, without its metrics. It reads no organisation flag.
 *
 * Gating order: no MemoryDB run store connection → return; `RUN_ENGINE_SNAPSHOT_RECOVERY_SWEEP_ENABLED
 * !== "1"` → return. Each tick waits for the connection, then takes the single fleet lease, so several
 * enabled replicas never read at once; shutdown awaits its release so a successor's next tick takes it.
 */
export function initActiveRunRepairWorker(
  opts: {
    // Test seams; production callers pass nothing.
    getConnection?: () => ActiveRunRepairConnection | undefined;
    isEnabled?: () => boolean;
    intervalMs?: number;
  } = {}
): void {
  const getConnection = opts.getConnection ?? (() => memoryDbRunStoreConnection());
  const isEnabled =
    opts.isEnabled ?? (() => env.RUN_ENGINE_SNAPSHOT_RECOVERY_SWEEP_ENABLED === "1");

  const connection = getConnection();
  if (!connection) {
    return;
  }
  if (!isEnabled()) {
    return;
  }
  // Remix dev re-evaluates entry.server.tsx; one guard owns both registration and start.
  if (global.__activeRunRepairShutdownRegistered__) {
    return;
  }

  try {
    const intervalMs = opts.intervalMs ?? env.RUN_ENGINE_SNAPSHOT_RECOVERY_SWEEP_INTERVAL_MS;
    const leaseTtlMs = Math.max(2 * intervalMs, MIN_LEASE_TTL_MS);
    const sweeper = new ActiveRunRepairSweeper({
      client: connection.client,
      // The lease owner stays unique per process: it is what serialises the readers.
      owner: `${hostname()}:${process.pid}:${randomUUID()}`,
      leaseTtlMs,
      logger,
    });

    const runTick = () => {
      connection
        .ready()
        .then(() => sweeper.tick())
        .then(
          (result) => {
            if (result.skipped) {
              logger.debug("Active run repair tick skipped");
            }
          },
          (error) => {
            logger.warn("Active run repair tick failed", { error });
          }
        );
    };

    let timer: ReturnType<typeof setInterval> | undefined;
    // Returns once the lease is released (or the timeout passes). The signals emitter ignores the
    // returned promise; it never rejects.
    const stopSweeper = async (): Promise<void> => {
      if (timer) {
        clearInterval(timer);
        timer = undefined;
      }
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<"timeout">((resolve) => {
        timeout = setTimeout(() => resolve("timeout"), RELEASE_TIMEOUT_MS);
        timeout.unref?.();
      });
      const result = await Promise.race([sweeper.stop(), timedOut]);
      clearTimeout(timeout);
      if (result === "timeout") {
        logger.warn("Active run repair lease release timed out on shutdown", {
          timeoutMs: RELEASE_TIMEOUT_MS,
        });
      }
    };
    signalsEmitter.on("SIGTERM", stopSweeper);
    signalsEmitter.on("SIGINT", stopSweeper);
    global.__activeRunRepairShutdownRegistered__ = true;

    timer = setInterval(runTick, intervalMs);
    timer.unref?.();

    logger.info("Active run repair reader started", { intervalMs, leaseTtlMs });
  } catch (error) {
    // Non-fatal: a create still writes its own entries; only unsettled ones wait.
    logger.error("Failed to initialise the active run repair reader", { error });
  }
}
