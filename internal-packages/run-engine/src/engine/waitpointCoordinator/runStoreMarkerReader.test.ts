import { describe, expect, test } from "vitest";
import { RunStoreMarkerReader } from "./runStoreMarkerReader.js";

function reader(
  flagOn: boolean,
  marked: Map<string, boolean>,
  replica = marked,
  everEnabled?: boolean
) {
  const reads = { primary: 0, replica: 0 };
  const markerReader = new RunStoreMarkerReader({
    isFlagOn: () => flagOn,
    ...(everEnabled !== undefined && { mayHaveMarkedRuns: () => everEnabled }),
    readPrimary: async (id) => (reads.primary++, marked.get(id)),
    readReplica: async (id) => (reads.replica++, replica.get(id)),
    ttlMs: 60_000,
    maxEntries: 2,
  });
  return { markerReader, reads };
}

describe("RunStoreMarkerReader", () => {
  test("flag on reads the primary every time and never caches", async () => {
    const { markerReader, reads } = reader(true, new Map([["r1", false]]));
    expect(await markerReader.isMarked("r1", "org")).toBe(false);
    expect(await markerReader.isMarked("r1", "org")).toBe(false);
    expect(reads).toEqual({ primary: 2, replica: 0 });
  });

  test("unknown org reads the replica once per TTL, like a flag-off org", async () => {
    const { markerReader, reads } = reader(false, new Map([["r1", true]]));
    expect(await markerReader.isMarked("r1")).toBe(true);
    expect(await markerReader.isMarked("r1")).toBe(true);
    expect(reads).toEqual({ primary: 0, replica: 1 });
  });

  test("unknown org treats a run missing everywhere as marked", async () => {
    const { markerReader } = reader(false, new Map());
    expect(await markerReader.isMarked("gone")).toBe(true);
  });

  test("an org that was never enabled reads nothing and is unmarked", async () => {
    const failing = new Map<string, boolean>();
    const { markerReader, reads } = reader(false, failing, failing, false);
    expect(await markerReader.isMarked("r1", "org")).toBe(false);
    expect(reads).toEqual({ primary: 0, replica: 0 });
  });

  // Catches: stale org flags (no store keys yet) hiding a marker this process already confirmed.
  test("a marker confirmed on the primary stays marked when the org flags look never enabled", async () => {
    const { markerReader, reads } = reader(false, new Map(), new Map(), false);
    markerReader.noteMarked("r1");
    expect(await markerReader.isMarked("r1", "org")).toBe(true);
    expect(reads).toEqual({ primary: 0, replica: 0 });
  });

  test("an org that was enabled before still reads its marker after the flag is off", async () => {
    const { markerReader, reads } = reader(false, new Map([["r1", true]]), undefined, true);
    expect(await markerReader.isMarked("r1", "org")).toBe(true);
    expect(reads).toEqual({ primary: 0, replica: 1 });
  });

  test("flag off reads the replica once per TTL and keeps a marked run marked", async () => {
    const { markerReader, reads } = reader(
      false,
      new Map([
        ["marked", true],
        ["plain", false],
      ])
    );
    expect(await markerReader.isMarked("marked", "org")).toBe(true);
    expect(await markerReader.isMarked("marked", "org")).toBe(true);
    expect(await markerReader.isMarked("plain", "org")).toBe(false);
    expect(reads).toEqual({ primary: 0, replica: 2 });
  });

  test("flag off falls back to the primary on a replica miss", async () => {
    const { markerReader, reads } = reader(false, new Map([["new", true]]), new Map());
    expect(await markerReader.isMarked("new", "org")).toBe(true);
    expect(reads).toEqual({ primary: 1, replica: 1 });
  });

  test("evicts the oldest entry at the size bound", async () => {
    const { markerReader, reads } = reader(
      false,
      new Map([
        ["a", false],
        ["b", false],
        ["c", false],
      ])
    );
    for (const id of ["a", "b", "c", "a"]) await markerReader.isMarked(id, "org");
    expect(reads.replica).toBe(4);
  });
});
