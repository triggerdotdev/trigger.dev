import { Logger } from "@trigger.dev/core/logger";
import type { TaskRun } from "@trigger.dev/database";
import { Pool, type PoolClient } from "pg";

/**
 * Today's run row by column name, as the archive table holds it: every field of `TaskRun`, with
 * `workerQueue` under its column name `masterQueue`. It has no `deleteAt` and no change sequence:
 * the archive computes `deleteAt`, and the sequence travels beside the row.
 */
export type ArchiveRow = Omit<TaskRun, "workerQueue"> & { masterQueue: TaskRun["workerQueue"] };

/** One run for the archive's set upsert: its row and the change sequence the row was read at. */
export type ArchiveUpsertInput = { row: ArchiveRow; changeSequence: bigint };

/**
 * The archive's answer for one run: the change sequence it holds after the upsert, read in the
 * upsert's transaction, or "refused" with the reason when Postgres rejected the row's own content.
 */
export type ArchiveUpsertAnswer =
  | { kind: "held"; changeSequence: bigint }
  | { kind: "refused"; reason: string };

/**
 * The connection an archive set upsert runs on, inside the transaction the writer opened. It is
 * structural so that no driver type appears in this package's exported signatures.
 */
export type ArchiveSession = {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
};

/**
 * The archive's set upsert, answering each run by run id.
 *
 * It runs on `session` inside the transaction the writer opened, sends exactly one statement, and
 * issues no `BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT` or `SET` of its own: the writer bounds the
 * call with one local statement timeout, which bounds each statement and not a run of them.
 *
 * Per run: insert if absent, with a `deleteAt` it computes; replace in place if it holds a lower
 * sequence, keeping the first `deleteAt`; otherwise change nothing. It answers each run with the
 * sequence it holds after its write, read in that transaction, or "refused" with the reason when
 * Postgres rejects the row's own content (SQLSTATE class `22` or `23`). Any other failure rejects
 * the whole call. Concurrent calls for one run leave one row, at the highest sequence. Every row
 * change it makes is an insert or an update that raises the stored sequence; a run it leaves as it
 * is gets no row change.
 */
export type ArchiveSetUpsert = (
  session: ArchiveSession,
  inputs: ArchiveUpsertInput[]
) => Promise<Map<string, ArchiveUpsertAnswer>>;

/** A run's row for the archive: every field copied as it is, `workerQueue` written to `masterQueue`. */
export function toArchiveRow(run: TaskRun): ArchiveRow {
  const { workerQueue, ...fields } = run;
  return { ...fields, masterQueue: workerQueue };
}

export type OutflowArchiveWriterOptions = {
  connectionString: string;
  poolSize: number;
  writeTimeoutMs: number;
  reclaimIdleMs: number;
  upsert: ArchiveSetUpsert;
  logger?: Logger;
};

/**
 * Writes sets of runs to the archive on ordinary pooled connections. It sets no replication origin
 * and opens no connection until it is called with work.
 *
 * Each call takes one connection from its own pool and runs the upsert in one read-committed
 * transaction whose statement and idle-in-transaction timeouts are the time left of
 * `writeTimeoutMs`, then commits. The answers are returned only after `COMMIT` has returned. On any
 * error, or once `writeTimeoutMs` has passed, the call rejects and its connection is destroyed
 * without committing, so Postgres rolls the transaction back. No retry is made inside a call.
 */
export class OutflowArchiveWriter {
  readonly #pool: Pool;
  readonly #writeTimeoutMs: number;
  readonly #upsert: ArchiveSetUpsert;
  readonly #logger: Logger;
  #closed = false;

  constructor(options: OutflowArchiveWriterOptions) {
    if (!(options.writeTimeoutMs < options.reclaimIdleMs)) {
      throw new Error("OutflowArchiveWriter needs writeTimeoutMs below reclaimIdleMs");
    }
    this.#writeTimeoutMs = options.writeTimeoutMs;
    this.#upsert = options.upsert;
    this.#logger = options.logger ?? new Logger("OutflowArchiveWriter", "debug");
    // The pool connects lazily; the connection timeout ends a connect that hangs.
    this.#pool = new Pool({
      connectionString: options.connectionString,
      max: options.poolSize,
      connectionTimeoutMillis: options.writeTimeoutMs,
    });
    this.#pool.on("error", (error) =>
      this.#logger.error("Outflow archive idle connection failed", { error })
    );
  }

  async write(inputs: ArchiveUpsertInput[]): Promise<Map<string, ArchiveUpsertAnswer>> {
    if (this.#closed) throw new Error("OutflowArchiveWriter is closed");
    if (inputs.length === 0) return new Map();

    const deadline = performance.now() + this.#writeTimeoutMs;
    let settled = false;
    let connection: PoolClient | undefined;
    let resolveCall!: (answers: Map<string, ArchiveUpsertAnswer>) => void;
    let rejectCall!: (error: unknown) => void;
    const result = new Promise<Map<string, ArchiveUpsertAnswer>>((resolve, reject) => {
      resolveCall = resolve;
      rejectCall = reject;
    });

    // Without this, a backend that ends mid-call raises an unhandled `error` event: the pool's own
    // listener covers idle connections only.
    const onConnectionError = (error: Error) => {
      this.#logger.error("Outflow archive connection lost during a write", { error });
      fail(error);
    };
    const releaseConnection = (error?: Error) => {
      if (!connection) return;
      connection.removeListener("error", onConnectionError);
      connection.release(error);
      connection = undefined;
    };
    // Ends the call once; the connection in use is destroyed, never returned to the pool.
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      releaseConnection(error instanceof Error ? error : new Error(String(error)));
      rejectCall(error);
    };

    const timer = setTimeout(
      () => fail(new Error(`Outflow archive write timed out after ${this.#writeTimeoutMs}ms`)),
      this.#writeTimeoutMs
    );

    const work = async () => {
      const client = await this.#pool.connect();
      if (settled) {
        client.release();
        return;
      }
      connection = client;
      client.on("error", onConnectionError);
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      const leftMs = Math.ceil(deadline - performance.now());
      // 0 turns either timeout off, so a call with no time left rejects instead.
      if (leftMs <= 0) throw new Error("Outflow archive write timed out before the upsert");
      await client.query(`SET LOCAL statement_timeout = ${leftMs}`);
      await client.query(`SET LOCAL idle_in_transaction_session_timeout = ${leftMs}`);
      const answers = await this.#upsert(client, inputs);
      const runIds = new Set(inputs.map((input) => input.row.id));
      if (answers.size !== runIds.size || [...runIds].some((runId) => !answers.has(runId))) {
        throw new Error("Archive upsert did not answer exactly once for each run");
      }
      await client.query("COMMIT");
      if (settled) return;
      settled = true;
      releaseConnection();
      resolveCall(answers);
    };
    // A late rejection of an abandoned call lands in `fail`, which ignores it.
    work().catch(fail);

    try {
      return await result;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Asks a connection from the pool whether its session can write. Resolves when the archive answers
   * that it can; rejects when the session is read-only, on any error, or once `writeTimeoutMs` has
   * passed, and then destroys the connection it used.
   */
  async ping(): Promise<void> {
    if (this.#closed) throw new Error("OutflowArchiveWriter is closed");
    let timedOut = false;
    let connection: PoolClient | undefined;
    const onConnectionError = (error: Error) =>
      this.#logger.error("Outflow archive connection lost during a ping", { error });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error(`Outflow archive ping timed out after ${this.#writeTimeoutMs}ms`));
      }, this.#writeTimeoutMs);
    });
    const work = (async () => {
      const client = await this.#pool.connect();
      // A connection handed over after the timeout is destroyed unused.
      if (timedOut) return client.release(new Error("Outflow archive ping timed out"));
      connection = client;
      client.on("error", onConnectionError);
      // A read-only session (a standby, or `default_transaction_read_only`) answers reads but
      // rejects every upsert.
      const { rows } = await client.query("SHOW transaction_read_only");
      if (rows[0]?.transaction_read_only !== "off") {
        throw new Error("Outflow archive session is read-only");
      }
    })();
    // A late rejection of an abandoned ping is ignored.
    work.catch(() => {});
    try {
      await Promise.race([work, deadline]);
      connection?.removeListener("error", onConnectionError);
      connection?.release();
    } catch (error) {
      connection?.removeListener("error", onConnectionError);
      connection?.release(error instanceof Error ? error : new Error(String(error)));
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    await this.#pool.end();
  }
}

/** One record to copy: today's run row and the change sequence it was read at. */
export type ArchiveCopyRecord = { run: TaskRun; changeSequence: bigint };

/**
 * One run's copy, judged only from the archive's answer: confirmed when the archive holds the
 * sequence sent or a higher one, behind when it holds a lower one, or refused.
 */
export type ArchiveRunCopyAnswer =
  | { kind: "confirmed"; changeSequence: bigint }
  | { kind: "behind"; changeSequence: bigint }
  | { kind: "refused"; reason: string };

/** A copy's answer: failed for the whole call, or one answer per run. */
export type ArchiveCopyAnswer =
  | { kind: "failed"; error: unknown }
  | { kind: "copied"; runs: Map<string, ArchiveRunCopyAnswer> };

/**
 * Copies a set of records to the archive in one write and confirms each from the sequence the
 * archive answers, with no separate read. A copy cut off part-way answers failed and never yields
 * confirmed; copying again is safe because the archive keeps the higher sequence.
 */
export async function copyAndConfirm(
  writer: Pick<OutflowArchiveWriter, "write">,
  records: ArchiveCopyRecord[]
): Promise<ArchiveCopyAnswer> {
  let answers: Map<string, ArchiveUpsertAnswer>;
  try {
    answers = await writer.write(
      records.map((record) => ({
        row: toArchiveRow(record.run),
        changeSequence: record.changeSequence,
      }))
    );
  } catch (error) {
    return { kind: "failed", error };
  }

  const runs = new Map<string, ArchiveRunCopyAnswer>();
  for (const record of records) {
    const answer = answers.get(record.run.id);
    if (!answer) {
      return {
        kind: "failed",
        error: new Error(`Archive gave no answer for run ${record.run.id}`),
      };
    }
    if (answer.kind === "refused") {
      runs.set(record.run.id, answer);
    } else if (answer.changeSequence >= record.changeSequence) {
      runs.set(record.run.id, { kind: "confirmed", changeSequence: answer.changeSequence });
    } else {
      runs.set(record.run.id, { kind: "behind", changeSequence: answer.changeSequence });
    }
  }
  return { kind: "copied", runs };
}
