import { Pool } from "pg";
import type { StandInRunWriter } from "./standInRunWriter";

/**
 * Test-only stand-in for the outflow until that project merges: it copies a completed run from its
 * MemoryDB record into the archive with the upsert the archive offers, then starts the record's
 * overlap.
 */
export class StandInOutflow {
  readonly #pool: Pool;
  readonly #writer: StandInRunWriter;
  readonly #retentionMs: number;
  readonly #sequenceColumn: string;
  #updatedColumns: string[] | undefined;

  constructor(options: {
    archiveUrl: string;
    writer: StandInRunWriter;
    retentionMs?: number;
    /** The archive's change-sequence column. Default "changeSequence". */
    sequenceColumn?: string;
  }) {
    this.#pool = new Pool({ connectionString: options.archiveUrl });
    this.#writer = options.writer;
    this.#retentionMs = options.retentionMs ?? 30 * 86_400_000;
    this.#sequenceColumn = options.sequenceColumn ?? "changeSequence";
  }

  async close(): Promise<void> {
    await this.#pool.end();
  }

  async copy(runId: string): Promise<"started" | "pending" | "missing"> {
    const record = await this.#writer.readRun(runId);
    if (!record) return "missing";
    const { run, changeSequence } = record;
    if (!run.completedAt) throw new Error(`run ${runId} is not completed`);

    const columns = await this.#columns();
    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN");
      const held = await client.query<{ deleteAt: string }>(
        `SELECT "deleteAt"::text AS "deleteAt" FROM "TaskRunArchive" WHERE "id" = $1 FOR UPDATE`,
        [runId]
      );
      const deleteAt =
        held.rows[0]?.deleteAt ??
        (
          await client.query<{ deleteAt: string }>(
            `SELECT ($1::timestamp(3) + $2::float8 * interval '1 millisecond')::text AS "deleteAt"`,
            [run.completedAt.toISOString(), this.#retentionMs]
          )
        ).rows[0].deleteAt;

      const { workerQueue, ...rest } = run;
      const row = {
        ...rest,
        masterQueue: workerQueue,
        deleteAt,
        [this.#sequenceColumn]: changeSequence.toString(),
      };
      await client.query(
        `INSERT INTO "TaskRunArchive"
         SELECT * FROM json_populate_record(NULL::"TaskRunArchive", $1::json)
         ON CONFLICT ("id", "deleteAt") DO UPDATE SET
         ${columns.map((c) => `"${c}" = EXCLUDED."${c}"`).join(", ")}
         WHERE "TaskRunArchive"."${this.#sequenceColumn}" < EXCLUDED."${this.#sequenceColumn}"`,
        [JSON.stringify(row)]
      );
      const after = await client.query<{ changeSequence: string }>(
        `SELECT "${this.#sequenceColumn}"::text AS "changeSequence" FROM "TaskRunArchive" WHERE "id" = $1`,
        [runId]
      );
      if (BigInt(after.rows[0].changeSequence) < changeSequence) {
        throw new Error(
          `archive holds ${after.rows[0].changeSequence} for ${runId}, below ${changeSequence}`
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    return this.#writer.startOverlap(runId);
  }

  async #columns(): Promise<string[]> {
    this.#updatedColumns ??= (
      await this.#pool.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'TaskRunArchive'
           AND column_name NOT IN ('id', 'deleteAt')
         ORDER BY ordinal_position`
      )
    ).rows.map((r) => r.column_name);
    return this.#updatedColumns;
  }
}
