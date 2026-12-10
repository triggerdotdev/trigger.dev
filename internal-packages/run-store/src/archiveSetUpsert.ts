import type { ArchiveSetUpsert, ArchiveUpsertAnswer } from "./outflowArchive.js";

/**
 * The archive's set upsert, backed by its stored function `"archiveUpsert"(jsonb, bigint)`.
 *
 * Per run: inserts the row if the archive holds none, with `deleteAt` the completion time (or the
 * creation time when there is none) plus `retentionMs`; updates the held row in place, keeping its
 * `deleteAt`, if it holds a lower change sequence; otherwise changes nothing. It answers each run
 * with the sequence the archive holds after that, or "refused" with the reason when Postgres
 * rejects the row's own content; a run sent more than once is answered held when any of its copies
 * is. The function makes any day partition the set needs.
 *
 * It sends exactly one statement on the session and no transaction control: the caller opens a
 * read-committed transaction, bounds it with its own statement timeout, and commits. Precondition:
 * one call per transaction, with no earlier statement on `TaskRunArchive` in that transaction.
 */
export function createArchiveSetUpsert({ retentionMs }: { retentionMs: number }): ArchiveSetUpsert {
  return async (session, inputs) => {
    const { rows } = await session.query(
      `SELECT "runId", "changeSequence", "refusal" FROM "archiveUpsert"($1::jsonb, $2::bigint)`,
      [
        JSON.stringify(
          inputs.map((input) => ({
            row: input.row,
            changeSequence: input.changeSequence.toString(),
          }))
        ),
        String(retentionMs),
      ]
    );
    // A run sent more than once gets one answer per copy, in no set order. A held answer beats a
    // refused one, and the higher held sequence wins: the archive holds the newest copy it stored.
    const answers = new Map<string, ArchiveUpsertAnswer>();
    for (const row of rows) {
      const runId = String(row.runId);
      const answer: ArchiveUpsertAnswer =
        row.refusal === null
          ? { kind: "held", changeSequence: BigInt(String(row.changeSequence)) }
          : { kind: "refused", reason: String(row.refusal) };
      const earlier = answers.get(runId);
      if (
        earlier?.kind === "held" &&
        (answer.kind === "refused" || answer.changeSequence < earlier.changeSequence)
      ) {
        continue;
      }
      answers.set(runId, answer);
    }
    return answers;
  };
}
