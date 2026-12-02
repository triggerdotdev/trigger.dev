// A test-only stand-in for the archive: its run table and set upsert in a local Postgres database.
// Never shipped; the archive's real table and upsert are built separately.
import { randomBytes } from "node:crypto";
import type { TaskRun } from "@trigger.dev/database";
import { Client } from "pg";
import type { ArchiveSetUpsert, ArchiveUpsertAnswer } from "../outflowArchive.js";

/** A run with this `taskIdentifier` is refused by the stand-in's table (SQLSTATE `23514`). */
export const ARCHIVE_STAND_IN_REFUSED_TASK = "archive-stand-in-refused";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Creates `"TaskRunArchive"` (today's run columns plus `deleteAt` and the change sequence,
 * partitioned by the UTC day of `deleteAt`, full replica identity) and the stand-in set upsert
 * `"archiveStandInUpsert"(jsonb)` in a database that already has today's run table.
 *
 * Partitions cover `days` UTC days from yesterday. A `deleteAt` outside them is refused (`23514`,
 * no partition), so tests use completion times within them.
 */
export async function createArchiveStandIn(
  connectionString: string,
  { days = 35 }: { days?: number } = {}
): Promise<void> {
  const client = new Client({ connectionString });
  await client.connect();
  try {
    await client.query(`
      CREATE TABLE "TaskRunArchive" (
        LIKE "TaskRun" INCLUDING DEFAULTS,
        "deleteAt" timestamp(3) NOT NULL,
        "changeSequence" bigint NOT NULL,
        PRIMARY KEY ("id", "deleteAt"),
        UNIQUE ("friendlyId", "deleteAt"),
        CHECK ("taskIdentifier" <> '${ARCHIVE_STAND_IN_REFUSED_TASK}')
      ) PARTITION BY RANGE ("deleteAt")`);
    await client.query(`ALTER TABLE "TaskRunArchive" REPLICA IDENTITY FULL`);

    const now = new Date();
    const yesterday = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1);
    for (let day = 0; day < days; day++) {
      const from = new Date(yesterday + day * DAY_MS).toISOString().slice(0, 10);
      const to = new Date(yesterday + (day + 1) * DAY_MS).toISOString().slice(0, 10);
      const partition = `TaskRunArchive_${from.replace(/-/g, "")}`;
      await client.query(
        `CREATE TABLE "${partition}" PARTITION OF "TaskRunArchive" FOR VALUES FROM ('${from}') TO ('${to}')`
      );
      await client.query(`ALTER TABLE "${partition}" REPLICA IDENTITY FULL`);
    }

    const { rows } = await client.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'TaskRunArchive'
         AND column_name NOT IN ('deleteAt', 'changeSequence')
       ORDER BY ordinal_position`
    );
    const columns = rows.map((row) => `"${row.column_name}"`);
    const updated = columns.filter((column) => column !== `"id"`);

    // One subtransaction per run: a row Postgres rejects (class 22 or 23) is refused alone, and
    // any other error fails the whole statement. `incoming` is untyped so that a missing table
    // fails inside the block, not when the function is compiled.
    await client.query(`
      CREATE FUNCTION "archiveStandInUpsert"(inputs jsonb)
      RETURNS TABLE ("runId" text, "changeSequence" bigint, "refusal" text)
      LANGUAGE plpgsql VOLATILE AS $fn$
      DECLARE
        input jsonb;
        incoming record;
        sent bigint;
        held bigint;
      BEGIN
        FOR input IN
          SELECT value FROM jsonb_array_elements(inputs) ORDER BY value -> 'row' ->> 'id'
        LOOP
          "runId" := input -> 'row' ->> 'id';
          "changeSequence" := NULL;
          "refusal" := NULL;
          BEGIN
            PERFORM pg_advisory_xact_lock(hashtextextended("runId", 0));
            incoming := jsonb_populate_record(NULL::"TaskRunArchive", input -> 'row');
            sent := (input ->> 'changeSequence')::bigint;
            SELECT a."changeSequence" INTO held FROM "TaskRunArchive" a WHERE a."id" = "runId";
            IF NOT FOUND THEN
              INSERT INTO "TaskRunArchive" (${columns.join(", ")}, "deleteAt", "changeSequence")
              VALUES (
                ${columns.map((column) => `incoming.${column}`).join(", ")},
                COALESCE(incoming."completedAt", incoming."createdAt") + interval '30 days',
                sent
              );
            ELSIF held < sent THEN
              UPDATE "TaskRunArchive" a
              SET ${updated.map((column) => `${column} = incoming.${column}`).join(", ")},
                "changeSequence" = sent
              WHERE a."id" = "runId";
            END IF;
            SELECT a."changeSequence" INTO "changeSequence"
            FROM "TaskRunArchive" a WHERE a."id" = "runId";
          EXCEPTION WHEN data_exception OR integrity_constraint_violation THEN
            "changeSequence" := NULL;
            "refusal" := SQLSTATE || ': ' || SQLERRM;
          END;
          RETURN NEXT;
        END LOOP;
      END
      $fn$`);
  } finally {
    await client.end();
  }
}

/**
 * A login role with the rights of the user in `connectionString`, for an archive a test can make
 * read-only and writable again. The setting applies to sessions opened after it changes; a session
 * keeps the mode it opened with. `drop` removes the role once its sessions are closed.
 */
export async function createArchiveRole(connectionString: string) {
  const name = `archive_${randomBytes(6).toString("hex")}`;
  const password = randomBytes(12).toString("hex");
  const admin = async (sql: string) => {
    const client = new Client({ connectionString });
    await client.connect();
    try {
      await client.query(sql);
    } finally {
      await client.end();
    }
  };
  const owner = decodeURIComponent(new URL(connectionString).username);
  await admin(`CREATE ROLE "${name}" LOGIN PASSWORD '${password}'`);
  await admin(`GRANT "${owner}" TO "${name}"`);
  const url = new URL(connectionString);
  url.username = name;
  url.password = password;
  return {
    connectionString: url.toString(),
    setReadOnly: (readOnly: boolean) =>
      admin(
        readOnly
          ? `ALTER ROLE "${name}" SET default_transaction_read_only = on`
          : `ALTER ROLE "${name}" RESET default_transaction_read_only`
      ),
    drop: () => admin(`DROP ROLE IF EXISTS "${name}"`),
  };
}

/** Sends one statement, with the inputs as one JSON value and each sequence as a decimal. */
export const archiveStandInUpsert: ArchiveSetUpsert = async (session, inputs) => {
  const { rows } = await session.query(
    `SELECT "runId", "changeSequence", "refusal" FROM "archiveStandInUpsert"($1::jsonb)`,
    [
      JSON.stringify(
        inputs.map((input) => ({ row: input.row, changeSequence: input.changeSequence.toString() }))
      ),
    ]
  );
  const answers = new Map<string, ArchiveUpsertAnswer>();
  for (const row of rows) {
    answers.set(
      String(row.runId),
      row.refusal === null
        ? { kind: "held", changeSequence: BigInt(String(row.changeSequence)) }
        : { kind: "refused", reason: String(row.refusal) }
    );
  }
  return answers;
};

/**
 * Reads a run's archive row through Prisma, which reads timestamps as UTC as the run store does,
 * with `run` in `TaskRun` shape.
 */
export async function readArchiveRow(
  client: { $queryRawUnsafe(query: string, ...values: unknown[]): Promise<unknown> },
  runId: string
): Promise<{ run: TaskRun; changeSequence: bigint; deleteAt: Date } | undefined> {
  const rows = (await client.$queryRawUnsafe(
    `SELECT * FROM "TaskRunArchive" WHERE "id" = $1`,
    runId
  )) as Record<string, unknown>[];
  const row = rows[0];
  if (!row) return undefined;
  const { masterQueue, deleteAt, changeSequence, ...fields } = row;
  return {
    run: { ...fields, workerQueue: masterQueue } as TaskRun,
    changeSequence: changeSequence as bigint,
    deleteAt: deleteAt as Date,
  };
}
