import { prepareDeploymentError } from "@trigger.dev/core/v3/errors";
import { DeploymentErrorData } from "@trigger.dev/core/v3/schemas";

// The image's index step prints its error as one line of the build log, after this marker: buildx
// prefixes each line of a step's output, and base64 keeps the error's multi-line stacks and stderr
// on that one line
export const INDEX_ERROR_MARKER = "trigger-build-index-error:";
// The line comes from the index step, which runs the user's task files: what the CLI decodes after
// the marker is bounded
export const MAX_INDEX_ERROR_LINE_LENGTH = 1024 * 1024;

// buildx prefixes a line of a step's output with the step's number, then the seconds since the
// step started. Its summary of the failed step, after the build's log, opens with the step's stage
// (` > [indexer 2/2] RUN …:`) and keeps the seconds only.
const SECONDS_PREFIX = /^\d+\.\d+ /;
const INDEX_SUMMARY_HEADER = /^ > \[indexer /;

// How much of the index step's stderr its failure prints readable: the end, where the error is
export const INDEX_STDERR_TAIL_LENGTH = 2_000;

export function indexErrorLine(errorData: DeploymentErrorData): string {
  return `${INDEX_ERROR_MARKER}${Buffer.from(JSON.stringify(errorData)).toString("base64")}`;
}

/**
 * What the failed index step prints: the error and the end of its stderr for whoever reads the
 * build log, then the line the CLI prints the error from.
 */
export function indexFailureLog(errorData: DeploymentErrorData): string {
  const { message, stack } = prepareDeploymentError(errorData) ?? errorData;
  const stderr = errorData.stderr?.trim();
  const stderrTail =
    stderr && stderr.length > INDEX_STDERR_TAIL_LENGTH
      ? `…${stderr.slice(-INDEX_STDERR_TAIL_LENGTH)}`
      : stderr;

  return [
    `Failed to index the bundle: ${message}`,
    stack,
    stderrTail && `stderr:\n${stderrTail}`,
    indexErrorLine(errorData),
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * The index step's error, from the last marked line of the failed index step (`#<failedStep>`) or
 * of buildx's summary of it; none when that line is invalid. Any other step runs the user's
 * commands, which can print a marked line too.
 */
export function indexErrorFromLog(
  logs: string[],
  failedStep: string | undefined
): DeploymentErrorData | undefined {
  const stepPrefix = failedStep === undefined ? undefined : `#${failedStep} `;
  let inSummary = false;
  let encoded: string | undefined;

  for (const line of logs) {
    inSummary = INDEX_SUMMARY_HEADER.test(line) || (inSummary && SECONDS_PREFIX.test(line));

    const output =
      stepPrefix && line.startsWith(stepPrefix)
        ? line.slice(stepPrefix.length)
        : inSummary
          ? line
          : undefined;
    const marked = output?.replace(SECONDS_PREFIX, "");
    if (marked?.startsWith(INDEX_ERROR_MARKER)) {
      encoded = marked.slice(INDEX_ERROR_MARKER.length).trimEnd();
    }
  }

  return encoded === undefined ? undefined : decodeIndexError(encoded);
}

function decodeIndexError(encoded: string): DeploymentErrorData | undefined {
  if (encoded.length > MAX_INDEX_ERROR_LINE_LENGTH) {
    return undefined;
  }

  try {
    return DeploymentErrorData.safeParse(
      JSON.parse(Buffer.from(encoded, "base64").toString("utf8"))
    ).data;
  } catch {
    return undefined;
  }
}
