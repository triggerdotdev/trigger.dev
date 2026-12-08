import { Logger } from "@trigger.dev/core/logger";
import type { TaskRun } from "@trigger.dev/database";
import { ACTIVE_RUN_FINAL_STATUSES } from "./activeRunStore/scripts.js";
import {
  copyAndConfirm,
  type ArchiveCopyRecord,
  type OutflowArchiveWriter,
} from "./outflowArchive.js";
import type { OutflowEntry, OutflowStream } from "./outflowStream.js";

/**
 * One read of a run for the outflow. `held` carries today's run row and the change sequence it was
 * read at, both from one consistent read on the MemoryDB primary, so the row holds every change up to
 * that sequence and none after it. `notHeld` means the run is not in the active run record: it has
 * expired, or was never there.
 */
export type OutflowRunRead =
  | { kind: "held"; run: TaskRun; changeSequence: bigint }
  | { kind: "notHeld" };

/** Answers of the overlap operation; `notHeld` is distinct from a held run whose condition failed. */
export type OutflowOverlapAnswer =
  | { kind: "started" }
  | { kind: "changed" }
  | { kind: "pending" }
  | { kind: "notHeld" };

/**
 * What the active run record offers the outflow, for runs born in MemoryDB. Every read and write is
 * on the MemoryDB primary.
 */
export type ActiveRunOutflowStore = {
  /**
   * One answer per run id asked for: the run's record (today's run row) with its change sequence,
   * both from one consistent read, or `notHeld` when the run is not in the record. Rejects on a store
   * error.
   */
  readRunsForOutflow(runIds: string[]): Promise<Map<string, OutflowRunRead>>;
  /**
   * Removes the run's repairable entries (span id, parent span id, children by parent, batch members)
   * and its place in the waitpoint index of each waitpoint it waited on, which live in other slots
   * than the run's: one single-slot write per entry. Safe to repeat, and to stop part-way and repeat.
   * `notHeld` when the run is not in the record. `unsettled`, with nothing removed, while the run's
   * create or repair may still write its entries.
   */
  removeEntries(
    runId: string
  ): Promise<{ kind: "removed" } | { kind: "notHeld" } | { kind: "unsettled" }>;
  /**
   * One script in the run's slot that changes nothing in the run record. When the run is held, its
   * current change sequence equals `changeSequence` (the sequence the archive returned for the copy)
   * and no pending change exists, it gives every key of the run the overlap lifetime, then calls
   * `outflowClearMark(mark, stream, entryId)`, and answers `started`. Otherwise it changes nothing and
   * answers `changed` (another sequence, a status that is not final, or entries in other slots that
   * the run's create or repair may still write) or `pending` (a pending change), checked in that
   * order. When the run is not held it calls `outflowClearMark` and answers `notHeld`. It never
   * raises the change sequence. A request repeated at the current sequence after a started overlap
   * answers `started` again. Any later change to the run cancels the lifetime, raises the sequence
   * and sets the mark again, in the same write.
   */
  startOverlap(request: {
    runId: string;
    changeSequence: bigint;
    entryId: string;
  }): Promise<OutflowOverlapAnswer>;
};

/**
 * The state of the run's own waitpoint in the waitpoint store, read on its primary: `missing` when it
 * has none, `pending` while a parent may still wait on it, `completed` once completed. Rejects on a
 * store error, and never answers `missing` for one.
 */
export type OutflowRunWaitpointRead = (
  runId: string
) => Promise<"missing" | "pending" | "completed">;

/**
 * The entries of one pass: `copy` entries are read and copied; `overlapOnly` entries go straight to
 * the overlap with the sequence they carry, because their copy is already confirmed at it.
 */
export type OutflowSet = {
  copy: OutflowEntry[];
  overlapOnly: { entry: OutflowEntry; changeSequence: bigint }[];
};

/**
 * What became of one entry. Only `moved` and `notHeld` settled it. `copyAgain` and `overlapAgain`
 * are in the next set. `waiting` (the run's own waitpoint is pending), `behind`, `refused` and `error`
 * leave it listed with no lifetime, to come back by reclaim.
 */
export type OutflowOutcome =
  | { kind: "moved" }
  | { kind: "notHeld" }
  | { kind: "copyAgain" }
  | { kind: "overlapAgain"; changeSequence: bigint }
  | { kind: "waiting" }
  | { kind: "behind"; changeSequence: bigint }
  | { kind: "refused"; reason: string }
  | { kind: "error"; error: unknown };

/**
 * One outcome per entry of the set, in its order (`copy`, then `overlapOnly`). `archived` is whether
 * the archive answered the copy; it is false when no copy run was held, so no archive call was made.
 */
export type OutflowPassAnswer =
  | {
      kind: "done";
      outcomes: { entry: OutflowEntry; outcome: OutflowOutcome }[];
      next: OutflowSet;
      archived: boolean;
    }
  | { kind: "failed"; error: unknown; set: OutflowSet };

/** The points reported through `onStep`. The worker reports `claimed`; the pass never does. */
export type OutflowStep = "claimed" | "read" | "committed" | "entriesRemoved" | "overlapStarted";

/** The kinds of error the outflow counts. */
export type OutflowErrorKind = "archive" | "stream" | "run" | "behind" | "malformed";

/**
 * Where the outflow reports its metrics. No method takes an organisation, a run, a partition, a
 * consumer or any value that grows with them, so no series can carry one.
 */
export interface OutflowMetrics {
  /**
   * The entries listed over every partition and the age of the oldest. Each worker reports the whole
   * stream, so a dashboard takes the maximum across processes, not the sum.
   */
  recordListed(count: number, oldestAgeMs: number): void;
  recordCopies(count: number): void;
  recordConfirms(count: number): void;
  recordOverlapRefused(reason: "changed" | "pending"): void;
  recordRowRefused(): void;
  /** Per confirmed run: from its first listing to the archive confirming its copy. */
  recordLag(ms: number): void;
  recordError(kind: OutflowErrorKind): void;
}

export type OutflowPassDeps = {
  stream: Pick<OutflowStream, "clearAndSettle">;
  records: ActiveRunOutflowStore;
  writer: Pick<OutflowArchiveWriter, "write">;
  readRunWaitpoint: OutflowRunWaitpointRead;
  logger?: Logger;
  /**
   * Awaited after the read (`read`, the runs asked for), after the copy commits (`committed`, every
   * run in the committed write, whatever answer each run got: confirmed, behind or refused), and per
   * run after its entries are removed (`entriesRemoved`) and after its last overlap request
   * (`overlapStarted`). A rejection counts as the step's own: at `read` every copy run
   * gets `error`, at `committed` the pass answers `failed`, at `entriesRemoved` that run gets `error`
   * and asks for no overlap, and at `overlapStarted` that run keeps the outcomes its overlap requests
   * answered.
   */
  onStep?: (step: OutflowStep, runIds: string[]) => Promise<void>;
  metrics?: OutflowMetrics;
};

// A run's entries, as indexes into the pass's slots, in the set's order.
type RunGroup = { runId: string; slots: number[]; copy: boolean };

/**
 * One pass over a set. The copy runs are read in one call and those not held are settled; the held
 * ones are copied to the archive in one call. For each confirmed run whose own waitpoint is not
 * pending, the run's entries are removed and the overlap is asked for, once per entry, with the
 * sequence the archive returned. The overlap-only runs ask for the overlap with the sequence each
 * entry carries, once the copy has answered (at once when no copy run is held). A changed entry goes
 * into the next set's `copy`, an entry with a pending change into its `overlapOnly`. A run whose
 * entries are not settled yet goes into the next set's `copy` without an overlap request. A held run
 * whose status is not final is answered `refused` and is not copied.
 *
 * When the copy fails for the whole call, the pass answers `failed` with the set as given and makes
 * no further call for any run of it. Any other dependency's rejection gives the entries of that run
 * not yet answered the outcome `error`; the pass itself never rejects for one. Steps of different runs
 * run at once; the steps of one run, and its entries' overlap requests, run in order.
 */
export async function runOutflowPass(
  deps: OutflowPassDeps,
  set: OutflowSet
): Promise<OutflowPassAnswer> {
  const logger = deps.logger ?? new Logger("OutflowPass", "debug");
  const slots: { entry: OutflowEntry; changeSequence?: bigint; outcome?: OutflowOutcome }[] = [
    ...set.copy.map((entry) => ({ entry })),
    ...set.overlapOnly.map(({ entry, changeSequence }) => ({ entry, changeSequence })),
  ];
  const next: OutflowSet = { copy: [], overlapOnly: [] };

  const groups = new Map<string, RunGroup>();
  slots.forEach(({ entry }, index) => {
    const group = groups.get(entry.runId);
    if (group) group.slots.push(index);
    else
      groups.set(entry.runId, {
        runId: entry.runId,
        slots: [index],
        copy: index < set.copy.length,
      });
  });
  const copyGroups = [...groups.values()].filter((group) => group.copy);
  const overlapGroups = [...groups.values()].filter((group) => !group.copy);

  const answerRest = (group: RunGroup, outcome: OutflowOutcome) => {
    for (const index of group.slots) slots[index].outcome ??= outcome;
  };
  // Runs one run's steps; a rejection answers its entries not yet answered with `error`.
  const guarded = async (group: RunGroup, steps: () => Promise<void>) => {
    try {
      await steps();
    } catch (error) {
      failRun(group, error);
    }
  };
  const failRun = (group: RunGroup, error: unknown) => {
    for (const index of group.slots) {
      if (slots[index].outcome) continue;
      slots[index].outcome = { kind: "error", error };
      deps.metrics?.recordError("run");
      logger.warn("Outflow pass step failed; the entry stays listed", {
        runId: group.runId,
        entryId: slots[index].entry.entryId,
        error,
      });
    }
  };
  const settleAll = async (group: RunGroup) => {
    for (const index of group.slots) {
      await deps.stream.clearAndSettle(slots[index].entry);
      slots[index].outcome = { kind: "notHeld" };
    }
  };
  const overlap = async (group: RunGroup, returnedSequence?: bigint) => {
    for (const index of group.slots) {
      const { entry } = slots[index];
      const changeSequence = returnedSequence ?? slots[index].changeSequence!;
      const answer = await deps.records.startOverlap({
        runId: group.runId,
        changeSequence,
        entryId: entry.entryId,
      });
      switch (answer.kind) {
        case "started":
          slots[index].outcome = { kind: "moved" };
          break;
        case "notHeld":
          slots[index].outcome = { kind: "notHeld" };
          break;
        case "changed":
          deps.metrics?.recordOverlapRefused("changed");
          slots[index].outcome = { kind: "copyAgain" };
          next.copy.push(entry);
          break;
        case "pending":
          deps.metrics?.recordOverlapRefused("pending");
          slots[index].outcome = { kind: "overlapAgain", changeSequence };
          next.overlapOnly.push({ entry, changeSequence });
          break;
      }
    }
    await deps.onStep?.("overlapStarted", [group.runId]);
  };
  // Entries the run's create or repair may still write: nothing was removed, and the run is copied
  // again, as for a changed overlap answer.
  const copyAgain = (group: RunGroup) => {
    for (const index of group.slots) {
      deps.metrics?.recordOverlapRefused("changed");
      slots[index].outcome = { kind: "copyAgain" };
      next.copy.push(slots[index].entry);
    }
  };
  const overlapOnlyRuns = () => overlapGroups.map((group) => guarded(group, () => overlap(group)));

  let reads: Map<string, OutflowRunRead> | undefined;
  if (copyGroups.length > 0) {
    try {
      const runIds = copyGroups.map((group) => group.runId);
      const answered = await deps.records.readRunsForOutflow(runIds);
      await deps.onStep?.("read", runIds);
      reads = answered;
    } catch (error) {
      for (const group of copyGroups) failRun(group, error);
    }
  }

  const steps: Promise<void>[] = [];
  const held: { group: RunGroup; record: ArchiveCopyRecord }[] = [];
  for (const group of reads ? copyGroups : []) {
    const read = reads!.get(group.runId);
    if (!read) {
      failRun(group, new Error(`Active run record gave no read for run ${group.runId}`));
    } else if (read.kind === "notHeld") {
      steps.push(guarded(group, () => settleAll(group)));
    } else if (!ACTIVE_RUN_FINAL_STATUSES.includes(read.run.status)) {
      answerRest(group, { kind: "refused", reason: "the run is not final" });
    } else {
      held.push({ group, record: { run: read.run, changeSequence: read.changeSequence } });
    }
  }

  if (held.length === 0) {
    steps.push(...overlapOnlyRuns());
  } else {
    const copied = await copyAndConfirm(
      deps.writer,
      held.map(({ record }) => record)
    );
    if (copied.kind === "failed") {
      deps.metrics?.recordError("archive");
      await Promise.all(steps);
      return { kind: "failed", error: copied.error, set };
    }
    let confirms = 0;
    for (const { group } of held) {
      const answer = copied.runs.get(group.runId)!;
      if (answer.kind === "confirmed") {
        confirms++;
        // The entry id's millisecond part is when the run was listed.
        const listedMs = Math.min(
          ...group.slots.map((index) => Number(slots[index].entry.entryId.split("-")[0]))
        );
        deps.metrics?.recordLag(Math.max(0, Date.now() - listedMs));
      } else if (answer.kind === "refused") {
        deps.metrics?.recordRowRefused();
        logger.warn("Outflow archive refused a run's row; the entry stays listed", {
          runId: group.runId,
          entryId: slots[group.slots[0]].entry.entryId,
          reason: answer.reason,
        });
      } else {
        deps.metrics?.recordError("behind");
      }
    }
    deps.metrics?.recordCopies(held.length);
    deps.metrics?.recordConfirms(confirms);
    try {
      await deps.onStep?.(
        "committed",
        held.map(({ group }) => group.runId)
      );
    } catch (error) {
      await Promise.all(steps);
      return { kind: "failed", error, set };
    }
    steps.push(...overlapOnlyRuns());
    for (const { group } of held) {
      steps.push(
        guarded(group, async () => {
          const answer = copied.runs.get(group.runId)!;
          if (answer.kind !== "confirmed") return answerRest(group, answer);
          if ((await deps.readRunWaitpoint(group.runId)) === "pending") {
            return answerRest(group, { kind: "waiting" });
          }
          const removal = await deps.records.removeEntries(group.runId);
          if (removal.kind === "notHeld") return settleAll(group);
          if (removal.kind === "unsettled") return copyAgain(group);
          await deps.onStep?.("entriesRemoved", [group.runId]);
          await overlap(group, answer.changeSequence);
        })
      );
    }
  }

  await Promise.all(steps);
  return {
    kind: "done",
    outcomes: slots.map(({ entry, outcome }) => ({ entry, outcome: outcome! })),
    next,
    archived: held.length > 0,
  };
}
