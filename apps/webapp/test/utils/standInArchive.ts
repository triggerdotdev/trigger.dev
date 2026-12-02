import { randomBytes } from "node:crypto";
import { Client, type Pool, type PoolClient } from "pg";

const DAY_MS = 86_400_000;

/**
 * Test-only stand-in for the run archive's table until the archive project merges: today's run
 * table plus `deleteAt` and `changeSequence`, partitioned by UTC day on `deleteAt`, with full
 * replica identity on the table and on every partition. The database must already have `TaskRun`.
 */
export async function createStandInArchive(
  connectionString: string,
  options?: { days?: number }
): Promise<void> {
  const client = new Client({ connectionString });
  await client.connect();
  try {
    await client.query(`CREATE TABLE "TaskRunArchive" (
      LIKE "TaskRun" INCLUDING DEFAULTS,
      "deleteAt" timestamp(3) NOT NULL,
      "changeSequence" bigint NOT NULL,
      PRIMARY KEY ("id", "deleteAt")
    ) PARTITION BY RANGE ("deleteAt")`);
    await client.query(`ALTER TABLE "TaskRunArchive" REPLICA IDENTITY FULL`);

    const yesterday = Math.floor(Date.now() / DAY_MS) * DAY_MS - DAY_MS;
    for (let i = 0; i < (options?.days ?? 35); i++) {
      const from = new Date(yesterday + i * DAY_MS).toISOString().slice(0, 10);
      const to = new Date(yesterday + (i + 1) * DAY_MS).toISOString().slice(0, 10);
      const partition = `TaskRunArchive_${from.replace(/-/g, "")}`;
      await client.query(
        `CREATE TABLE "${partition}" PARTITION OF "TaskRunArchive" FOR VALUES FROM ('${from}') TO ('${to}')`
      );
      await client.query(`ALTER TABLE "${partition}" REPLICA IDENTITY FULL`);
    }
  } finally {
    await client.end();
  }
}

export type ArchiveChangeKind = "tag" | "metadata" | "idempotencyKeyClear" | "bulkAction";

// Each as today's run store makes it to a run row; none names "changeSequence" (the archive's rule 2).
const ARCHIVE_CHANGES: Record<ArchiveChangeKind, string> = {
  tag: `"runTags" = array_append("runTags", $3)`,
  metadata: `"metadata" = $3, "metadataType" = 'application/json', "metadataVersion" = "metadataVersion" + 1`,
  idempotencyKeyClear: `"idempotencyKey" = NULL, "idempotencyKeyExpiresAt" = NULL`,
  bulkAction: `"bulkActionGroupIds" = array_append("bulkActionGroupIds", $3)`,
};

/** Makes one change of `kind` to the run's archive row and returns the value it wrote. */
export async function applyArchiveChange(
  client: Pool | PoolClient,
  runId: string,
  kind: ArchiveChangeKind
): Promise<string> {
  const fresh = randomBytes(6).toString("hex");
  const value =
    kind === "idempotencyKeyClear"
      ? ""
      : kind === "metadata"
        ? JSON.stringify({ archived: fresh })
        : `${kind}_${fresh}`;
  // An ISO string, so the timestamp is stored as UTC to the millisecond, as Prisma's @updatedAt is.
  const params = [
    runId,
    new Date().toISOString(),
    ...(kind === "idempotencyKeyClear" ? [] : [value]),
  ];
  const { rowCount } = await client.query(
    `UPDATE "TaskRunArchive" SET ${ARCHIVE_CHANGES[kind]}, "updatedAt" = $2 WHERE "id" = $1`,
    params
  );
  if (rowCount !== 1) throw new Error(`${kind} changed ${rowCount} archive rows of ${runId}`);
  return value;
}
