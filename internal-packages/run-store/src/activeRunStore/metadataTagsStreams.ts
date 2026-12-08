import { defineActiveRunWrite, writeActiveRun, writtenActiveRunRow } from "./activeRunWrite.js";
import type { ActiveRunStoreContext, RunStoreOperations } from "./context.js";
import { answerNotHeld } from "./notHeldAnswer.js";

/**
 * Metadata, tags and realtime streams: each one commit script, the counterpart's one `UPDATE`
 * by id, reading back only the columns its answer needs. None checks `completedAt`, as the counterpart does not: the metadata service's
 * window and the realtime routes' refusal stay with their callers. `tx` is not read.
 */
export function metadataTagsStreamsOperations(
  context: ActiveRunStoreContext
): Pick<RunStoreOperations, "updateMetadata" | "pushTags" | "pushRealtimeStream"> {
  defineActiveRunWrite(context.runner);

  // With an expected version, the counterpart's `updateMany`: a run whose version differs, or one
  // not held, answers `{ count: 0 }`. Without it, its `update`: a run not held throws.
  async function updateMetadata(
    runId: string,
    data: {
      metadata: string | null;
      metadataType?: string;
      metadataVersion: { increment: number };
      updatedAt: Date;
    },
    options: { expectedMetadataVersion?: number }
  ): Promise<{ count: number }> {
    const expected = options.expectedMetadataVersion;
    const result = await writeActiveRun(context, {
      runId,
      operation: "updateMetadata",
      record: {
        metadata: data.metadata,
        metadataType: data.metadataType,
        updatedAt: data.updatedAt,
      },
      increment: { metadataVersion: data.metadataVersion.increment },
      returning: [],
      ...(expected !== undefined && { condition: { metadataVersion: expected } }),
    });
    if (expected !== undefined) {
      if (result.outcome === "conditionFailed") return { count: 0 };
      if (result.outcome === "notHeld") {
        return answerNotHeld(context, {
          runIds: [runId],
          operation: "updateMetadata",
          readFrom: "primary",
          answer: { count: 0 },
        });
      }
    }
    writtenActiveRunRow(context, result, runId, "updateMetadata");
    return { count: 1 };
  }

  // The tags at the end of the list, duplicates kept, in the run's environment only: another
  // environment throws the plain P2025, as the counterpart's `update` with that `where`.
  async function pushTags(
    runId: string,
    tags: string[],
    where: { runtimeEnvironmentId: string }
  ): Promise<{ updatedAt: Date }> {
    const result = await writeActiveRun(context, {
      runId,
      operation: "pushTags",
      record: {},
      append: { runTags: tags },
      condition: { runtimeEnvironmentId: where.runtimeEnvironmentId },
      returning: ["updatedAt"],
    });
    return { updatedAt: writtenActiveRunRow(context, result, runId, "pushTags").updatedAt };
  }

  async function pushRealtimeStream(runId: string, streamId: string): Promise<void> {
    const result = await writeActiveRun(context, {
      runId,
      operation: "pushRealtimeStream",
      record: {},
      append: { realtimeStreams: [streamId] },
      returning: [],
    });
    writtenActiveRunRow(context, result, runId, "pushRealtimeStream");
  }

  return { updateMetadata, pushTags, pushRealtimeStream };
}
