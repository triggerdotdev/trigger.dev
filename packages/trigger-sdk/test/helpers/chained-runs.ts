import type { MockChatAgentHarness, TestOutRecord } from "../../src/v3/test/index.js";
import type { LoopbackHarness } from "./session-loopback.js";

const isBoundary = (record: TestOutRecord) =>
  record.headers.some(([, value]) => value === "turn-complete");

/**
 * One session across two runs of an agent, as the server serves it when a run ends: `.in` goes
 * to the live run, and `.out` is the first run's records followed by the second's, numbered on
 * from the first's last. The second run starts once the first has exited and been closed
 * (`mockChatAgent` keeps process-wide test overrides, so two runs are never up together) and is
 * handed the messages the first had not answered, as a successor reads them off `.in`.
 * `swapped` resolves once the second run is up.
 *
 * What the session loopback serves: pass the result to `loopback()` in place of a harness.
 */
export function chainRuns(
  first: MockChatAgentHarness,
  startSecond: (unanswered: unknown[]) => MockChatAgentHarness
) {
  let second: MockChatAgentHarness | undefined;
  let firstExited = false;
  let offset = 0;
  const delivered: unknown[] = [];
  const listeners = new Set<(record: TestOutRecord) => void>();

  const swapped = (async () => {
    await first.waitForExit(20_000);
    firstExited = true;
    offset = first.outRecords.at(-1)?.seqNum ?? 0;
    await first.close();
    const answered = first.outRecords.filter(isBoundary).length;
    second = startSecond(delivered.slice(answered));
    second.onOutRecord((record) => {
      for (const listener of listeners) listener({ ...record, seqNum: record.seqNum + offset });
    });
  })();
  // The caller awaits it where it matters; a run that never exits surfaces there.
  swapped.catch(() => {});

  const served: LoopbackHarness & {
    swapped: Promise<void>;
    close: () => Promise<void>;
  } = {
    swapped,
    async deliverInput(chunk, seqNum) {
      const message = (chunk as { payload?: { message?: unknown } }).payload?.message;
      if (message) delivered.push(message);
      if (firstExited) await swapped;
      return (second ?? first).deliverInput(chunk, seqNum);
    },
    get outRecords() {
      return [
        ...first.outRecords,
        ...(second?.outRecords ?? []).map((r) => ({ ...r, seqNum: r.seqNum + offset })),
      ];
    },
    onOutRecord(listener) {
      listeners.add(listener);
      const off = first.onOutRecord(listener);
      return () => {
        off();
        listeners.delete(listener);
      };
    },
    async close() {
      await second?.close();
      await first.close();
    },
  };
  return served;
}
