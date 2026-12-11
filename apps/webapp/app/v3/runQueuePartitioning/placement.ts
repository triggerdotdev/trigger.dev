// No env.server import, so tests can construct the service directly. The process-wide instance
// lives in placement.server.ts.
import {
  Prisma,
  type PrismaClient,
  type PrismaClientOrTransaction,
  type RunQueuePlacement,
} from "@trigger.dev/database";
import { resolvePartitionPin, type PinnableEnvironment } from "./pins";

/** Writes the fences that make a new environment reachable only on its partition. */
export interface PartitionFenceWriter {
  /**
   * The forward record on partition 0 and `owner` on the target, both at `epoch`. Resolves only
   * once both writes are confirmed on each partition's replica.
   */
  placeNewEnvironment(input: {
    environmentId: string;
    organizationId: string;
    partition: number;
    epoch: number;
  }): Promise<void>;
}

export type ResolvedPlacement = {
  partition: number;
  reason?: "ENV_PIN" | "ORG_PIN";
};

/**
 * What `placeAtCreation` did. `placing` is set when this call inserted a row and wrote its fences:
 * the caller passes it to `markPlaced` once the environment's row exists.
 */
export type CreationPlacement = ResolvedPlacement & {
  placing?: { environmentId: string; epoch: number };
};

/** A placement whose fences are written; its row is inserted with the environment's row. */
export type PinnedPlacement = {
  environmentId: string;
  organizationId: string;
  partition: number;
  reason: "ENV_PIN" | "ORG_PIN";
  epoch: number;
};

export type RejectedPin = {
  environmentId: string;
  partition: number;
  reason: "ENV_PIN" | "ORG_PIN";
  configuredPartitions: readonly number[];
};

export type RunQueuePlacementServiceOptions = {
  configuredPartitions: readonly number[];
  fenceWriter: PartitionFenceWriter;
  /**
   * A pin named a partition this process isn't configured for, so the environment was placed on
   * partition 0 instead. A new environment has no run-queue state anywhere, so this splits
   * nothing; an operator can move it later.
   */
  onPinRejected?: (rejected: RejectedPin) => void;
  /**
   * Whether pins are honoured at creation. When false, creation places nothing and every new
   * environment stays on partition 0, as if it had no pin. Defaults to on.
   */
  enabled?: () => boolean;
  /** Awaited before `enabled` is read, so a cold process doesn't skip pins. Defaults to none. */
  ready?: () => Promise<void>;
};

const FIRST_EPOCH = 1;

export class RunQueuePlacementService {
  private readonly configuredPartitions: readonly number[];
  private readonly fenceWriter: PartitionFenceWriter;
  private readonly onPinRejected?: (rejected: RejectedPin) => void;
  private readonly enabled: () => boolean;
  private readonly ready?: () => Promise<void>;

  constructor(options: RunQueuePlacementServiceOptions) {
    this.configuredPartitions = options.configuredPartitions;
    this.fenceWriter = options.fenceWriter;
    this.onPinRejected = options.onPinRejected;
    this.enabled = options.enabled ?? (() => true);
    this.ready = options.ready;
  }

  /** Callers check this before loading the org's flags, so a disabled service costs no query. */
  isEnabled(): boolean {
    return this.enabled();
  }

  /** Like `isEnabled`, after waiting for the flags `enabled` reads to load. */
  async isEnabledWhenReady(): Promise<boolean> {
    await this.ready?.();
    return this.enabled();
  }

  /**
   * Env pin, then the parent's env pin for a branch, then org pin, then partition 0. A pin to a
   * partition this process isn't configured for falls back to partition 0 and is reported.
   */
  resolve(orgFeatureFlags: unknown, environment: PinnableEnvironment): ResolvedPlacement {
    const pin = resolvePartitionPin(orgFeatureFlags, environment);
    if (!pin) return { partition: 0 };
    if (!this.configuredPartitions.includes(pin.partition)) {
      this.onPinRejected?.({
        environmentId: environment.id,
        partition: pin.partition,
        reason: pin.reason,
        configuredPartitions: this.configuredPartitions,
      });
      return { partition: 0 };
    }
    return pin;
  }

  /**
   * Places a new environment before its RuntimeEnvironment row is written. Partition 0 writes
   * nothing: no row means today's node. Otherwise: insert PLACING (the unique insert decides any
   * race) and write the fences. The caller marks the row STABLE with `markPlaced` once the
   * environment's row exists, so a STABLE row always has an environment.
   *
   * A failure midway, or an environment that is never created (a lost creation race), leaves the
   * row in PLACING. The re-apply job completes or rolls it back.
   *
   * Takes a client, not a transaction: a lost insert race aborts a transaction, so the read
   * that recovers from it would fail, and the fences would not roll back with the row anyway.
   */
  async placeAtCreation(
    prisma: PrismaClient,
    input: {
      environmentId: string;
      organizationId: string;
      parentEnvironmentId?: string | null;
      orgFeatureFlags: unknown;
    }
  ): Promise<CreationPlacement> {
    if (!this.isEnabled()) return { partition: 0 };
    const resolved = this.resolve(input.orgFeatureFlags, {
      id: input.environmentId,
      parentEnvironmentId: input.parentEnvironmentId,
    });
    if (resolved.partition === 0 || !resolved.reason) return { partition: 0 };

    let row: RunQueuePlacement;
    try {
      row = await prisma.runQueuePlacement.create({
        data: {
          environmentId: input.environmentId,
          organizationId: input.organizationId,
          partition: resolved.partition,
          epoch: FIRST_EPOCH,
          state: "PLACING",
          reason: resolved.reason,
        },
      });
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) {
        throw error;
      }
      // Another creator won the insert. Its row stands, whatever it resolved to.
      const existing = await prisma.runQueuePlacement.findFirstOrThrow({
        where: { environmentId: input.environmentId },
        select: { partition: true, reason: true },
      });
      return { partition: existing.partition, reason: pinReason(existing.reason) };
    }

    await this.fenceWriter.placeNewEnvironment({
      environmentId: row.environmentId,
      organizationId: row.organizationId,
      partition: row.partition,
      epoch: row.epoch,
    });

    return { ...resolved, placing: { environmentId: row.environmentId, epoch: row.epoch } };
  }

  /** Marks a row `placeAtCreation` left PLACING as STABLE, once its environment's row exists. */
  async markPlaced(
    prisma: PrismaClientOrTransaction,
    placing: { environmentId: string; epoch: number }
  ): Promise<void> {
    // Same placement, so the epoch stays: the fences already written carry it.
    await this.compareAndSetState(prisma, { ...placing, from: "PLACING", to: "STABLE" });
  }

  /**
   * For a branch, which is reachable with its parent's API key as soon as its row commits: write
   * the fences first, keyed by the id the caller will create the row with. Returns undefined when
   * the branch resolves to partition 0, which writes nothing. The caller then inserts the row with
   * `recordPlacement`, in the transaction that creates the environment.
   *
   * If the environment is never created under this id (a concurrent request created it first),
   * the fences name an id no request can reach, and are cleaned up later.
   */
  async writeFencesBeforeCreate(input: {
    environmentId: string;
    organizationId: string;
    parentEnvironmentId?: string | null;
    orgFeatureFlags: unknown;
  }): Promise<PinnedPlacement | undefined> {
    if (!this.isEnabled()) return undefined;
    const resolved = this.resolve(input.orgFeatureFlags, {
      id: input.environmentId,
      parentEnvironmentId: input.parentEnvironmentId,
    });
    if (resolved.partition === 0 || !resolved.reason) return undefined;

    const placement: PinnedPlacement = {
      environmentId: input.environmentId,
      organizationId: input.organizationId,
      partition: resolved.partition,
      reason: resolved.reason,
      epoch: FIRST_EPOCH,
    };
    await this.fenceWriter.placeNewEnvironment(placement);
    return placement;
  }

  /** Inserts the row for fences `writeFencesBeforeCreate` already wrote. */
  async recordPlacement(prisma: PrismaClientOrTransaction, placement: PinnedPlacement) {
    await prisma.runQueuePlacement.create({
      data: { ...placement, state: "STABLE" },
    });
  }

  /**
   * Marks a row RETIRED and bumps its epoch, so fences written for the old placement lose. The
   * caller checks the environment's keys have drained first. Returns false if the row changed
   * since `epoch` was read, or was already retired.
   */
  async retire(
    prisma: PrismaClientOrTransaction,
    input: { environmentId: string; epoch: number }
  ): Promise<boolean> {
    const { count } = await prisma.runQueuePlacement.updateMany({
      where: {
        environmentId: input.environmentId,
        epoch: input.epoch,
        state: { not: "RETIRED" },
      },
      data: { state: "RETIRED", epoch: input.epoch + 1 },
    });
    return count === 1;
  }

  private async compareAndSetState(
    prisma: PrismaClientOrTransaction,
    input: {
      environmentId: string;
      epoch: number;
      from: RunQueuePlacement["state"];
      to: RunQueuePlacement["state"];
    }
  ): Promise<void> {
    const { count } = await prisma.runQueuePlacement.updateMany({
      where: { environmentId: input.environmentId, epoch: input.epoch, state: input.from },
      data: { state: input.to },
    });
    if (count === 1) return;

    // Lost the compare-and-set. Fine if the re-apply job already made the same transition.
    const current = await prisma.runQueuePlacement.findFirst({
      where: { environmentId: input.environmentId },
      select: { epoch: true, state: true },
    });
    if (current?.epoch === input.epoch && current.state === input.to) return;
    throw new Error(
      `Run-queue placement for ${input.environmentId} changed during ${input.from} -> ${input.to}: ` +
        `now ${current ? `${current.state} at epoch ${current.epoch}` : "missing"}`
    );
  }
}

function pinReason(reason: RunQueuePlacement["reason"]): ResolvedPlacement["reason"] {
  return reason === "ENV_PIN" || reason === "ORG_PIN" ? reason : undefined;
}
