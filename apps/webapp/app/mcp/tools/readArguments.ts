import parseDuration from "parse-duration";
import { decodeRunsCursor } from "~/services/runsRepository/runsCursor.server";
import { fence } from "./format/toolErrors";

const INTERNAL_ID = /^c[a-z0-9]{24}$/;

export type PeriodCheck = { ok: true; ms: number } | { ok: false; error: string };

export function checkPeriod(period: string): PeriodCheck {
  const ms = parseDuration(period, "ms");
  if (!ms || ms <= 0) {
    return {
      ok: false,
      error: `The period argument ${fence(period, "period")} is not a duration. Use a value like 1d or 12h. Nothing was looked up.`,
    };
  }
  return { ok: true, ms };
}

export const INVALID_CURSOR =
  "The cursor is not valid. Use the cursor value from the previous page exactly, or leave it out to start from the first page. Nothing was looked up.";

export const isRunsCursor = (cursor: string) =>
  decodeRunsCursor(cursor).kind === "composite" || INTERNAL_ID.test(cursor);

export const isSessionsCursor = (cursor: string) => INTERNAL_ID.test(cursor);
