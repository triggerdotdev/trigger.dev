import {
  parseNaturalLanguageDuration,
  parseNaturalLanguageDurationInMs,
} from "@trigger.dev/core/v3/isomorphic";

export async function parseDelay(value?: string | Date): Promise<Date | undefined> {
  if (!value) {
    return;
  }

  if (value instanceof Date) {
    return value;
  }

  try {
    const date = new Date(value);

    // Check if the date is valid
    if (isNaN(date.getTime())) {
      return validDateOrUndefined(parseNaturalLanguageDuration(value));
    }

    if (date.getTime() <= Date.now()) {
      return;
    }

    return date;
  } catch (_error) {
    return validDateOrUndefined(parseNaturalLanguageDuration(value));
  }
}

// A huge duration (e.g. "99999999999w") overflows the Date range, and an Invalid Date throws on
// toISOString(), so treat it as an unparseable delay.
function validDateOrUndefined(date: Date | undefined): Date | undefined {
  return date && !isNaN(date.getTime()) ? date : undefined;
}

/** True when `value` is a well-formed duration that parseDelay rejected because it overflows the Date range. */
export function isDelayTooFarInFuture(value: unknown, parsed: Date | undefined): boolean {
  return (
    parsed === undefined &&
    typeof value === "string" &&
    parseNaturalLanguageDurationInMs(value) !== undefined
  );
}
