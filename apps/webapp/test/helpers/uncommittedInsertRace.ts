import type { Prisma, PrismaClient } from "@trigger.dev/database";

const LOCK_WAIT_DEADLINE_MS = 10_000;
const LOCK_WAIT_POLL_MS = 10;

/**
 * Plays the losing side of a create race deterministically, with no retries and no timing luck.
 *
 * `insertWinner` writes the row inside a transaction that stays open. `contender` then starts:
 * its read cannot see the uncommitted row, so it goes on to insert, and Postgres blocks that
 * insert on the unique index. Once Postgres reports the contender waiting on the lock, the
 * winner commits and the contender's insert meets the committed row. That is the interleaving
 * two concurrent requests for the same key hit in production.
 */
export async function raceAgainstUncommittedInsert<W, T>(
  prisma: PrismaClient,
  insertWinner: (tx: Prisma.TransactionClient) => Promise<W>,
  contender: () => Promise<T>
): Promise<{ winner: W; contender: PromiseSettledResult<T> }> {
  let commitWinner!: () => void;
  const winnerMayCommit = new Promise<void>((resolve) => (commitWinner = resolve));
  let reportWinner!: (row: W) => void;
  const winnerInserted = new Promise<W>((resolve) => (reportWinner = resolve));

  const winnerTransaction = prisma.$transaction(
    async (tx) => {
      reportWinner(await insertWinner(tx));
      await winnerMayCommit;
    },
    { timeout: 30_000 }
  );

  const winner = await Promise.race([
    winnerInserted,
    winnerTransaction.then((): never => {
      throw new Error("The winner's transaction ended before its insert");
    }),
  ]);

  let contenderSettled = false;
  const contenderResult = settle(contender).finally(() => {
    contenderSettled = true;
  });

  const lockWait = await settle(() => waitForABlockedQuery(prisma, () => contenderSettled));
  // A failed wait still commits, so the winner's row lock and connection don't stay held
  // until the transaction's timeout, and still waits for the contender, so its query doesn't
  // outlive the test. The commit releases what the contender waits on; its result never rejects.
  commitWinner();
  const commit = await settle(() => winnerTransaction);
  const contenderOutcome = await contenderResult;

  // A stalled wait is the first failure, so its message wins over whatever the commit then hit.
  if (lockWait.status === "rejected") throw lockWait.reason;
  if (commit.status === "rejected") throw commit.reason;
  return { winner, contender: contenderOutcome };
}

async function settle<T>(run: () => Promise<T>): Promise<PromiseSettledResult<T>> {
  try {
    return { status: "fulfilled", value: await run() };
  } catch (reason) {
    return { status: "rejected", reason };
  }
}

/** Returns once a query in this database waits on a lock, or once the contender has finished. */
async function waitForABlockedQuery(prisma: PrismaClient, hasContenderSettled: () => boolean) {
  const deadline = Date.now() + LOCK_WAIT_DEADLINE_MS;
  while (Date.now() < deadline) {
    if (hasContenderSettled()) return;
    const [{ waiting }] = await prisma.$queryRaw<{ waiting: number }[]>`
      SELECT count(*)::int AS waiting
      FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    if (waiting > 0) return;
    await new Promise((resolve) => setTimeout(resolve, LOCK_WAIT_POLL_MS));
  }
  throw new Error(
    `The contender neither blocked on the winner's row nor finished within ${LOCK_WAIT_DEADLINE_MS}ms`
  );
}
