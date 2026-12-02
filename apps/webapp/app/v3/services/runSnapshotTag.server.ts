import type { RunStore } from "@internal/run-store";
import { createHash } from "node:crypto";
import {
  ListObjectsV2Command,
  PutObjectTaggingCommand,
  type S3Client,
  type _Object,
} from "@aws-sdk/client-s3";
import { parseComputeCheckpointLocation, WorkerStampAnnotations } from "@trigger.dev/core/v3";
import { parseWorkerQueue, type WorkerQueue } from "@trigger.dev/core/v3/workers";
import type { PrismaClientOrTransaction } from "~/db.server";
import { isFinalRunStatus } from "~/v3/taskStatus";
import type { WorkerGroupRegionRow } from "~/v3/workerRegions.server";
import { z } from "zod";

// Stopgap until platform snapshot deletion (ADR-080, "Completed runs (stopgap)"): a finished
// microVM run's last suspend snapshot is tagged, and a cleaner deletes the run's snapshots by it.

export const RUN_SNAPSHOT_TAG_JOB = "tagRunSnapshot" as const;
const RUN_SNAPSHOT_TAG_KEY = "trigger.dev/run-completed";
/** Past the 21 minute bound on a snapshot upload, so the last one has landed or been refused. */
export const RUN_SNAPSHOT_TAG_DELAY_MS = 30 * 60 * 1000;
/** With a one minute first backoff doubling to an hour, about six hours of attempts. */
export const RUN_SNAPSHOT_TAG_RETRY = {
  maxAttempts: 12,
  factor: 2,
  minTimeoutInMs: 60_000,
  maxTimeoutInMs: 3_600_000,
  randomize: true,
};

export const RunSnapshotTagPayloadSchema = z.object({
  runId: z.string(),
  organizationId: z.string(),
  /** The worker group region whose bucket holds the run's snapshots. */
  region: z.string(),
});
export type RunSnapshotTagPayload = z.infer<typeof RunSnapshotTagPayloadSchema>;

export type RunSnapshotTagOutcome =
  | "tagged"
  | "tagged_fallback"
  | "nothing_to_tag"
  | "no_checkpoint"
  | "no_cell"
  | "unsupported_layout"
  | "gave_up";

export type SnapshotBucket = {
  client: S3Client;
  bucket: string;
  /** The region's snapshot store root, `{cell}` standing for the cell, e.g. `snapshots/{cell}/v1`. */
  keyPrefix: string;
  /** The cells' `FCRUN_STORE_S3_SNAPSHOT_KEY_TEMPLATE`, empty for the store's default layout. */
  keyTemplate: string;
};

export type RunSnapshotTagDeps = {
  runStore: RunStore;
  /** Control-plane client, for the run's deployment version. */
  prisma: PrismaClientOrTransaction;
  bucketFor: (region: string) => SnapshotBucket | undefined;
};

/** Snapshots read newest first when looking for the last COMPUTE checkpoint. */
const SNAPSHOT_WINDOW = 50;

/** The supervisor's `TRIGGER_WORKER_CELL_NAME` rule, so a stamp is one safe key segment. */
const CELL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * The region of a run's worker queue when the queue is served by microVM (guest) cells, else
 * undefined. A v2 queue says so in its compat (`any` counts, as compute may take it); a legacy one
 * through its worker group's workload type.
 */
export function guestRegionForWorkerQueue(
  workerQueue: string,
  groups: readonly Pick<WorkerGroupRegionRow, "masterQueue" | "region" | "workloadType">[]
): string | undefined {
  let parsed: WorkerQueue;
  try {
    parsed = parseWorkerQueue(workerQueue);
  } catch {
    return undefined;
  }
  if (parsed.version !== "legacy") {
    return parsed.compat === "container" ? undefined : parsed.region;
  }
  const group = groups.find((g) => g.masterQueue === parsed.region);
  return group?.workloadType === "MICROVM" ? (group.region ?? group.masterQueue) : undefined;
}

/** The node's label form of an id (operator `reconcile.rs` `with_prefix`). */
function withPrefix(prefix: string, id: string): string {
  return id.startsWith(prefix) ? id : `${prefix}${id}`;
}

/**
 * The run's prefix in the snapshot bucket: the store root (the node's snapshot URI path plus `v1`,
 * `root` here) and the key template `{org}/{project}/{env}/{deployment-version}/{run}`, with the
 * labels the operator puts on the snapshot (`reconcile.rs` `owner_labels`).
 */
export function runSnapshotPrefix(run: {
  root: string;
  organizationId: string;
  projectId: string;
  environmentId: string;
  version: string;
  friendlyId: string;
}): string {
  const org = withPrefix("org_", run.organizationId);
  const env = withPrefix("env_", run.environmentId);
  return `${run.root}/${org}/${run.projectId}/${env}/${run.version}/${run.friendlyId}/`;
}

/** The fcrun S3 store's per-run key template, as a cell sets it (`store-backends.md`). */
const PER_RUN_TEMPLATE =
  "{label:trigger.dev/org}/{label:trigger.dev/project}/{label:trigger.dev/env}/{label:trigger.dev/deployment-version}/{label:trigger.dev/run}/{id}";
/** The store layout's own snapshot key, used when a cell sets no template (`layout.rs:16`). */
const DEFAULT_TEMPLATE = "snapshot/{shard}/{id}";

/** Which key layout a region's cells use, from the template they set; undefined for any other. */
function snapshotLayout(keyTemplate: string): "default" | "per-run" | undefined {
  const template = keyTemplate.trim();
  if (template === "" || template === DEFAULT_TEMPLATE) return "default";
  if (template === PER_RUN_TEMPLATE) return "per-run";
  return undefined;
}

/**
 * `snapshot/{shard}/{id}` under the store root: the shard is the first byte of the id's SHA-256 in
 * hex (`fcrun-store-s3` `backend.rs` `shard` and `key_parts`).
 */
export function defaultSnapshotKey(snapshotId: string): string {
  return `snapshot/${createHash("sha256").update(snapshotId).digest("hex").slice(0, 2)}/${snapshotId}`;
}

/** `fcrun-store` `is_diff_parent_id`: a UUID with version 8 and the RFC variant. */
function isDiffParentId(id: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id);
}

function isNoSuchKey(error: unknown): boolean {
  return error instanceof Error && error.name === "NoSuchKey";
}

/**
 * Tags the `commit.json` of the run's last suspend snapshot with the run's final status. Throws
 * on anything to retry (AWS, the role, the database). Under the per-run layout, `NoSuchKey` or no
 * COMPUTE checkpoint in the window falls back to the newest `commit.json` under the run's prefix;
 * the default layout has no run prefix to list, so there it ends untagged.
 */
export async function tagRunSnapshot(
  payload: RunSnapshotTagPayload,
  deps: RunSnapshotTagDeps
): Promise<Exclude<RunSnapshotTagOutcome, "gave_up">> {
  const target = deps.bucketFor(payload.region);
  if (!target) throw new Error(`No snapshot bucket configured for region ${payload.region}`);
  const layout = snapshotLayout(target.keyTemplate);
  if (!layout) return "unsupported_layout";

  const run = await deps.runStore.findRun(
    { id: payload.runId },
    {
      select: {
        friendlyId: true,
        status: true,
        projectId: true,
        runtimeEnvironmentId: true,
        lockedToVersionId: true,
        annotations: true,
      },
    }
  );
  if (!run) throw new Error(`Run ${payload.runId} not found`);
  if (!isFinalRunStatus(run.status)) {
    throw new Error(`Run ${payload.runId} is ${run.status}, not final`);
  }
  // A run never locked to a version never started, so it has nothing in the bucket.
  if (!run.lockedToVersionId) return "no_checkpoint";

  const snapshots = await deps.runStore.findManyExecutionSnapshots(
    {
      where: { runId: payload.runId, isValid: true, createdAt: { gt: new Date(0) } },
      include: { checkpoint: true },
      orderBy: { createdAt: "desc" },
      take: SNAPSHOT_WINDOW,
    },
    undefined,
    payload.organizationId
  );
  // Under the per-run layout none in the window still lists the prefix: the checkpoint may be older
  // than the window, or the engine may have refused it (a cancel racing the suspend) after the
  // upload committed.
  const checkpoint = snapshots.find((s) => s.checkpoint?.type === "COMPUTE")?.checkpoint;
  if (!checkpoint && layout === "default") return "no_checkpoint";
  let snapshotId: string | undefined;
  if (checkpoint) {
    const location = parseComputeCheckpointLocation(checkpoint.location);
    if (!location.ok) throw new Error(`Checkpoint ${checkpoint.id}: ${location.error}`);
    snapshotId = location.value.snapshotID;
  }

  // The cell the run's last attempt started on, stamped by its supervisor at attempt start. A
  // snapshot is filed under the root of the cell that took it, and a restore only finds one there.
  const cell = WorkerStampAnnotations.safeParse(run.annotations).data?.workerCell;
  if (target.keyPrefix.includes("{cell}") && !(cell && CELL_NAME.test(cell))) return "no_cell";
  const root = target.keyPrefix.replaceAll("{cell}", cell ?? "");

  const tag = (key: string) =>
    target.client.send(
      new PutObjectTaggingCommand({
        Bucket: target.bucket,
        Key: key,
        Tagging: { TagSet: [{ Key: RUN_SNAPSHOT_TAG_KEY, Value: run.status }] },
      })
    );
  const tagged = async (key: string) => {
    try {
      await tag(key);
      return true;
    } catch (error) {
      if (!isNoSuchKey(error)) throw error;
      return false;
    }
  };

  if (layout === "default") {
    // A diff parent is filed under `parents/`, shared, and never a run's own suspend snapshot.
    if (!snapshotId || isDiffParentId(snapshotId)) return "unsupported_layout";
    return (await tagged(`${root}/${defaultSnapshotKey(snapshotId)}/commit.json`))
      ? "tagged"
      : "nothing_to_tag";
  }

  const worker = await deps.prisma.backgroundWorker.findFirst({
    where: { id: run.lockedToVersionId },
    select: { version: true },
  });
  if (!worker) throw new Error(`Background worker ${run.lockedToVersionId} not found`);
  const prefix = runSnapshotPrefix({
    root,
    organizationId: payload.organizationId,
    projectId: run.projectId,
    environmentId: run.runtimeEnvironmentId,
    version: worker.version,
    friendlyId: run.friendlyId,
  });

  if (snapshotId && (await tagged(`${prefix}${snapshotId}/commit.json`))) return "tagged";

  const newest = await newestCommit(target, prefix);
  if (!newest) return checkpoint ? "nothing_to_tag" : "no_checkpoint";
  await tag(newest);
  return "tagged_fallback";
}

/** The newest `{prefix}{snapshot}/commit.json` in the bucket, by last modified. */
async function newestCommit(target: SnapshotBucket, prefix: string): Promise<string | undefined> {
  let newest: _Object | undefined;
  const modified = (object: _Object | undefined) => object?.LastModified?.getTime() ?? 0;
  let token: string | undefined;
  do {
    const page = await target.client.send(
      new ListObjectsV2Command({ Bucket: target.bucket, Prefix: prefix, ContinuationToken: token })
    );
    for (const object of page.Contents ?? []) {
      const rest = object.Key?.slice(prefix.length).split("/");
      if (rest?.length !== 2 || rest[1] !== "commit.json") continue;
      if (!newest || modified(object) > modified(newest)) newest = object;
    }
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  return newest?.Key;
}
