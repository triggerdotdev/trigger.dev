import { S3Client } from "@aws-sdk/client-s3";
import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import { getMeter } from "@internal/tracing";
import { prisma } from "~/db.server";
import { env } from "~/env.server";
import { logger } from "~/services/logger.server";
import { singleton } from "~/utils/singleton";
import { runStore } from "~/v3/runStore.server";
import { workerRegionRegistry } from "~/v3/workerRegions.server";
import {
  guestRegionForWorkerQueue,
  RUN_SNAPSHOT_TAG_DELAY_MS,
  RUN_SNAPSHOT_TAG_JOB,
  RUN_SNAPSHOT_TAG_RETRY,
  tagRunSnapshot,
  type RunSnapshotTagOutcome,
  type RunSnapshotTagPayload,
  type SnapshotBucket,
} from "./runSnapshotTag.server";

// Created on first use: a counter made before the global meter provider registers stays a no-op.
const outcomes = () =>
  singleton("runSnapshotTagOutcomes", () =>
    getMeter("run-snapshot-tag").createCounter("run_snapshot_tag.outcomes", {
      description: "Finished microVM runs whose last suspend snapshot the tag job handled",
    })
  );

/** One S3 client per region, under the region's tagger role assumed from the webapp's identity. */
const buckets = singleton("runSnapshotTagBuckets", () => new Map<string, SnapshotBucket>());

function bucketFor(region: string): SnapshotBucket | undefined {
  const config = env.RUN_SNAPSHOT_TAG_REGIONS[region];
  if (!config) return undefined;
  let target = buckets.get(region);
  if (!target) {
    const sts = new STSClient({ region: config.awsRegion });
    const client = new S3Client({
      region: config.awsRegion,
      // The SDK caches these until shortly before `expiration`, then calls again.
      credentials: async () => {
        const { Credentials: c } = await sts.send(
          new AssumeRoleCommand({
            RoleArn: config.roleArn,
            RoleSessionName: "trigger-run-snapshot-tagger",
            DurationSeconds: 3600,
          })
        );
        if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken) {
          throw new Error(`STS returned no credentials for ${config.roleArn}`);
        }
        return {
          accessKeyId: c.AccessKeyId,
          secretAccessKey: c.SecretAccessKey,
          sessionToken: c.SessionToken,
          expiration: c.Expiration,
        };
      },
    });
    target = {
      client,
      bucket: config.bucket,
      keyPrefix: config.keyPrefix,
      keyTemplate: config.keyTemplate,
    };
    buckets.set(region, target);
  }
  return target;
}

/**
 * Queues the tag for a run that reached a final status, when the flag is on and the run's worker
 * queue is a guest cell's in a configured region. Never throws: a run it misses keeps its
 * snapshots until the deletion RFC's cleanup.
 */
export async function enqueueRunSnapshotTag(run: {
  id: string;
  organizationId: string;
  workerQueue: string;
}): Promise<void> {
  if (!env.RUN_SNAPSHOT_TAG_ENABLED) return;
  const region = guestRegionForWorkerQueue(run.workerQueue, workerRegionRegistry.current() ?? []);
  if (!region || !env.RUN_SNAPSHOT_TAG_REGIONS[region]) return;
  try {
    // Lazy: a static import would close a module cycle through the worker catalog.
    const { commonWorker } = await import("~/v3/commonWorker.server");
    await commonWorker.enqueueOnce({
      id: `${RUN_SNAPSHOT_TAG_JOB}:${run.id}`,
      job: RUN_SNAPSHOT_TAG_JOB,
      payload: { runId: run.id, organizationId: run.organizationId, region },
      availableAt: new Date(Date.now() + RUN_SNAPSHOT_TAG_DELAY_MS),
    });
  } catch (error) {
    logger.error("Failed to queue the run snapshot tag", { runId: run.id, error });
  }
}

/** The worker's job body. `attempt` is zero-based; the last failed attempt is counted and dropped. */
export async function runSnapshotTagJob(payload: RunSnapshotTagPayload, attempt: number) {
  let outcome: RunSnapshotTagOutcome;
  try {
    outcome = await tagRunSnapshot(payload, { runStore, prisma, bucketFor });
  } catch (error) {
    if (attempt + 1 < RUN_SNAPSHOT_TAG_RETRY.maxAttempts) throw error;
    logger.error("Gave up tagging the run's last snapshot", { ...payload, error });
    outcome = "gave_up";
  }
  outcomes().add(1, { outcome });
}
