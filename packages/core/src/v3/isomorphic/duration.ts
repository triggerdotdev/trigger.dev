const UNIT_MS: Record<string, number> = {
  w: 7 * 24 * 60 * 60 * 1000,
  d: 24 * 60 * 60 * 1000,
  hr: 60 * 60 * 1000,
  h: 60 * 60 * 1000,
  m: 60 * 1000,
  s: 1000,
};

/**
 * Parses a natural language duration string into milliseconds.
 *
 * @param duration - Duration string like "1s", "5m", "2h", "1d", "1w"
 * @returns The duration in milliseconds, or undefined if invalid
 *
 * @example
 * parseNaturalLanguageDurationInMs("30m") // 1800000
 * parseNaturalLanguageDurationInMs("2h") // 7200000
 */
export function parseNaturalLanguageDurationInMs(duration: string): number | undefined {
  // Handle Code scanning alert #44 by limiting the length of the input string
  if (duration.length > 100) {
    return undefined;
  }

  // Check if the entire string consists only of valid duration units
  const validPattern = /^(\d+(?:w|d|hr|h|m|s))+$/;
  if (!validPattern.test(duration)) {
    return undefined;
  }

  let totalMilliseconds = 0;

  for (const match of duration.matchAll(/(\d+)(w|d|hr|h|m|s)/g)) {
    const value = Number(match[1]);
    const unit = match[2];
    const multiplier = unit ? UNIT_MS[unit] : undefined;
    if (multiplier !== undefined && value >= 0) {
      totalMilliseconds += value * multiplier;
    }
  }

  return totalMilliseconds;
}

export function parseNaturalLanguageDuration(duration: string): Date | undefined {
  const ms = parseNaturalLanguageDurationInMs(duration);
  return ms !== undefined ? new Date(Date.now() + ms) : undefined;
}

export function safeParseNaturalLanguageDuration(duration: string): Date | undefined {
  try {
    return parseNaturalLanguageDuration(duration);
  } catch (_error) {
    return undefined;
  }
}

export function parseNaturalLanguageDurationAgo(duration: string): Date | undefined {
  const ms = parseNaturalLanguageDurationInMs(duration);
  return ms !== undefined ? new Date(Date.now() - ms) : undefined;
}

export function safeParseNaturalLanguageDurationAgo(duration: string): Date | undefined {
  try {
    return parseNaturalLanguageDurationAgo(duration);
  } catch (_error) {
    return undefined;
  }
}

export function stringifyDuration(seconds: number): string | undefined {
  if (seconds <= 0) {
    return;
  }

  const units = {
    w: Math.floor(seconds / 604800),
    d: Math.floor((seconds % 604800) / 86400),
    h: Math.floor((seconds % 86400) / 3600),
    m: Math.floor((seconds % 3600) / 60),
    s: Math.floor(seconds % 60),
  };

  // Filter the units having non-zero values and join them
  const result: string = Object.entries(units)
    .filter(([unit, val]) => val != 0)
    .map(([unit, val]) => `${val}${unit}`)
    .join("");

  return result;
}
