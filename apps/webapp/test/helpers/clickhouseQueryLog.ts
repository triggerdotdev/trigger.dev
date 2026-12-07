import { setTimeout as sleep } from "node:timers/promises";

/**
 * Waits until every trigger_dev query that started at or after `since` has also finished in
 * system.query_log. ClickHouse can write a query's QueryFinish row a moment after its client
 * already has the answer, so a test that flushes the log and reads it straight away can miss
 * a read that did happen. Its QueryStart row is written before any result is sent, so once
 * the starts and the ends match, the log holds every read.
 */
export async function waitForQueryLog(
  run: (sql: string) => Promise<string>,
  since: string,
  timeoutMs = 10_000
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    await run("SYSTEM FLUSH LOGS");
    const open = await run(
      `SELECT countIf(type = 'QueryStart')
            - countIf(type IN ('QueryFinish', 'ExceptionWhileProcessing'))
       FROM system.query_log
       WHERE event_time_microseconds >= toDateTime64('${since}', 6)
         AND query NOT LIKE '%system.query_log%'
         AND query LIKE '%trigger_dev.%'`
    );
    if (open === "0") return;
    if (performance.now() > deadline) {
      throw new Error(`${open} trigger_dev queries never finished in system.query_log`);
    }
    await sleep(50);
  }
}
