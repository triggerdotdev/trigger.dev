export type ConfirmationMode = "ask" | "skip";

/**
 * The side an area's switch shows: the mode most of its rows have, "ask" on a tie. The
 * exceptions are the titles of the rows on the other mode.
 */
export function areaConfirmation(rows: { title: string; mode: ConfirmationMode }[]) {
  const skipping = rows.filter((row) => row.mode === "skip").length;
  const shown: ConfirmationMode = skipping > rows.length - skipping ? "skip" : "ask";
  return {
    shown,
    exceptions: rows.filter((row) => row.mode !== shown).map((row) => row.title),
  };
}
