import type { AnyRunShape, TaskRunErrorCause } from "@trigger.dev/core/v3";
import { formatErrorCauses } from "@trigger.dev/core/v3/errors";
import type {
  ListRunResponseItem,
  RetrieveRunResponse,
  RetrieveRunTraceResponseBody,
  RetrieveSpanDetailResponseBody,
} from "@trigger.dev/core/v3/schemas";
import type { CursorPageResponse } from "@trigger.dev/core/v3/zodfetch";
import {
  capText,
  echo,
  escapeUntrusted,
  fenceUntrusted,
  formatStatus,
  quoted,
  renderRunStatus,
} from "./untrusted.js";

const METADATA_CHARS = 4_000;
const ERROR_CHARS = 4_000;
export const INLINE_PACKET_CHARS = 16_000;
const TRACE_FIELD_CHARS = 2_000;
const SPAN_FIELD_CHARS = 256;
const TAG_CHARS = 128;
const SPAN_RESULT_MARGIN_CHARS = 1_000;
export const QUERY_RESULT_CHARS = 64_000;

// Escape first so the cap counts the characters actually returned.
const capVisible = (text: string, maxChars: number) => capText(escapeUntrusted(text), maxChars);

/** Reuse the shared renderer so MCP cannot drift from the other surfaces,
 *  including its skipping of causes that carry nothing to show. */
function causeLines(causes: TaskRunErrorCause[] | undefined): string[] {
  return formatErrorCauses(causes).split("\n").filter(Boolean);
}

type RunError = { name?: string; message: string; causes?: TaskRunErrorCause[] };

function fencedError(error: RunError, extra: string[] = []): string {
  const text = [
    `${error.name || "Error"}: ${error.message}`,
    ...causeLines(error.causes),
    ...extra,
  ];
  return fenceUntrusted(capVisible(text.join("\n"), ERROR_CHARS), "run-error");
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;

const UNPRINTABLE_JSON = "[value that cannot be shown as JSON]";

/** JSON.stringify that never throws: BigInt as a decimal string, anything else unprintable as a placeholder. */
const displayJson = (value: unknown): string => {
  try {
    return (
      JSON.stringify(value, (_key, v) => (typeof v === "bigint" ? v.toString() : v), 2) ??
      String(value)
    );
  } catch {
    return UNPRINTABLE_JSON;
  }
};

function packetLines(label: "Payload" | "Output", value: unknown, source: string): string[] {
  return cutLines(label, displayJson(value), source, `${label}: `);
}

function cutLines(label: string, text: string, source: string, lead = ""): string[] {
  const json = escapeUntrusted(text);
  if (json.length <= INLINE_PACKET_CHARS) return [`${lead}${fenceUntrusted(json, source)}`];
  const end = isHighSurrogate(json.charCodeAt(INLINE_PACKET_CHARS - 1))
    ? INLINE_PACKET_CHARS - 1
    : INLINE_PACKET_CHARS;
  return [
    `${lead}${fenceUntrusted(json.slice(0, end), source)}`,
    `${label} cut: showing the first ${end.toLocaleString("en-US")} of ${json.length.toLocaleString("en-US")} characters. Open the run in the dashboard to see all of it.`,
  ];
}

function metadataLine(metadata: unknown): string {
  return `Metadata: ${fenceUntrusted(capVisible(displayJson(metadata), METADATA_CHARS), "run-metadata")}`;
}

export function formatRun(run: RetrieveRunResponse): string {
  const lines: string[] = [];

  // Header with basic info
  lines.push(`Run ${run.id}`);
  lines.push(`Task: ${fenceUntrusted(run.taskIdentifier, "run-task")}`);
  lines.push(`Status: ${formatStatus(run.status)}`);

  // Timing information
  const timing = formatTiming(run);
  if (timing) {
    lines.push(`Timing: ${timing}`);
  }

  // Duration and cost
  if (run.durationMs > 0) {
    lines.push(`Duration: ${formatDuration(run.durationMs)}`);
  }

  if (run.costInCents > 0) {
    lines.push(`Cost: $${(run.costInCents / 100).toFixed(4)}`);
  }

  // Attempt count
  if (run.attemptCount > 1) {
    lines.push(`Attempts: ${run.attemptCount}`);
  }

  // Version and trigger info
  if (run.version) {
    lines.push(`Version: ${run.version}`);
  }

  // Tags
  if (run.tags && run.tags.length > 0) {
    lines.push(`Tags: ${fenceUntrusted(run.tags.join(", "), "run-tags")}`);
  }

  // Error information
  if (run.error) {
    const stack = run.error.stackTrace ? [`Stack: ${run.error.stackTrace.split("\n")[0]}`] : [];
    lines.push(`Error: ${fencedError(run.error, stack)}`);
  }

  // Related runs
  const relatedInfo = formatRelatedRuns(run.relatedRuns);
  if (relatedInfo) {
    lines.push(relatedInfo);
  }

  // Schedule info
  if (run.schedule) {
    lines.push(
      `Schedule: ${fenceUntrusted(run.schedule.generator.expression, "run-schedule")} (${run.schedule.id})`
    );
  }

  // Batch info
  if (run.batchId) {
    lines.push(`Batch: ${run.batchId}`);
  }

  // Test flag
  if (run.isTest) {
    lines.push(`Test run`);
  }

  // TTL info
  if (run.ttl) {
    lines.push(`TTL: ${fenceUntrusted(run.ttl, "run-ttl")}`);
  }

  // Payload and Output data
  if (run.payload !== undefined) {
    lines.push(...packetLines("Payload", run.payload, "run-payload"));
  } else if (run.payloadPresignedUrl) {
    lines.push(`Payload: (large payload available via presigned URL: ${run.payloadPresignedUrl})`);
  }

  if (run.output !== undefined) {
    lines.push(...packetLines("Output", run.output, "run-output"));
  } else if (run.outputPresignedUrl) {
    lines.push(`Output: (large output available via presigned URL: ${run.outputPresignedUrl})`);
  }

  // Metadata
  if (run.metadata && Object.keys(run.metadata).length > 0) {
    lines.push(metadataLine(run.metadata));
  }

  return lines.join("\n");
}

export function formatRunShape(run: AnyRunShape): string {
  const lines: string[] = [];

  lines.push(`Run ${run.id}`);
  lines.push(`Task: ${fenceUntrusted(run.taskIdentifier, "run-task")}`);
  lines.push(`Status: ${formatStatus(run.status)}`);

  if (run.output !== undefined) {
    lines.push(...packetLines("Output", run.output, "run-output"));
  }

  if (run.error) {
    lines.push(`Error: ${fencedError(run.error)}`);
  }

  if (run.metadata) {
    lines.push(metadataLine(run.metadata));
  }

  lines.push(`Created at: ${formatDateTime(run.createdAt)}`);

  if (run.finishedAt) {
    lines.push(`Finished at: ${formatDateTime(run.finishedAt)}`);
  }

  return lines.join("\n");
}

function formatTiming(run: RetrieveRunResponse): string | null {
  const parts: string[] = [];

  parts.push(`created ${formatDateTime(run.createdAt)}`);

  if (run.startedAt) {
    parts.push(`started ${formatDateTime(run.startedAt)}`);
  }

  if (run.finishedAt) {
    parts.push(`finished ${formatDateTime(run.finishedAt)}`);
  } else if (run.delayedUntil) {
    parts.push(`delayed until ${formatDateTime(run.delayedUntil)}`);
  }

  return parts.length > 0 ? parts.join(", ") : null;
}

function formatDateTime(date: Date | undefined): string {
  if (!date) return "unknown";

  try {
    return date
      .toISOString()
      .replace("T", " ")
      .replace(/\.\d{3}Z$/, " UTC");
  } catch {
    return "unknown";
  }
}

function formatDuration(durationMs: number): string {
  if (durationMs < 1000) return `${durationMs}ms`;
  if (durationMs < 60000) return `${(durationMs / 1000).toFixed(1)}s`;
  if (durationMs < 3600000) return `${(durationMs / 60000).toFixed(1)}m`;
  return `${(durationMs / 3600000).toFixed(1)}h`;
}

function formatRelatedRuns(relatedRuns: RetrieveRunResponse["relatedRuns"]): string | null {
  const parts: string[] = [];

  if (relatedRuns.parent) {
    parts.push(`parent: ${relatedRuns.parent.id} (${formatStatus(relatedRuns.parent.status)})`);
  }

  if (relatedRuns.root && relatedRuns.root.id !== relatedRuns.parent?.id) {
    parts.push(`root: ${relatedRuns.root.id} (${formatStatus(relatedRuns.root.status)})`);
  }

  if (relatedRuns.children && relatedRuns.children.length > 0) {
    const childStatuses = relatedRuns.children.reduce(
      (acc, child) => {
        const status = formatStatus(child.status);
        acc[status] = (acc[status] || 0) + 1;
        return acc;
      },
      {} as Record<string, number>
    );

    const statusSummary = Object.entries(childStatuses)
      .map(([status, count]) => `${count} ${status}`)
      .join(", ");

    parts.push(`children: ${relatedRuns.children.length} runs (${statusSummary})`);
  }

  return parts.length > 0 ? `Related: ${parts.join("; ")}` : null;
}

export const RUN_DETAILS_RESULT_CHARS = 64_000;
const MIN_LINE_CHARS = 200;

/** Takes trace lines from offset until maxLines or maxChars is reached, always at least one. */
export function traceLinesPage(
  lines: string[],
  offset: number,
  maxLines: number,
  maxChars: number
) {
  const page: string[] = [];
  let chars = 0;
  for (const line of lines.slice(offset, offset + maxLines)) {
    if (chars + line.length + 1 > maxChars) {
      if (page.length > 0) return { lines: page, end: offset + page.length, cutBySize: true };
      const cut = capText(line, Math.max(maxChars - 100, MIN_LINE_CHARS));
      return { lines: [cut], end: offset + 1, cutBySize: cut !== line };
    }
    page.push(line);
    chars += line.length + 1;
  }
  return { lines: page, end: offset + page.length, cutBySize: false };
}

// The whole trace is user-emitted data, so callers fence the page of lines.
export function formatRunTrace(trace: RetrieveRunTraceResponseBody["trace"]): string {
  const lines: string[] = [];

  lines.push(`Trace ID: ${trace.traceId}`);
  lines.push("");

  formatSpan(trace.rootSpan, lines, 0);

  return escapeUntrusted(lines.join("\n"));
}

type TraceSpan = RetrieveRunTraceResponseBody["trace"]["rootSpan"];

function formatSpan(span: TraceSpan, lines: string[], depth: number) {
  const indent = "  ".repeat(depth);
  const prefix = depth === 0 ? "\u2514\u2500" : "\u251c\u2500";

  const statusIndicator = getStatusIndicator(span.data);
  // The trace API reports span durations in nanoseconds
  const duration = formatDuration(span.data.duration / 1_000_000);
  const startTime = formatDateTime(span.data.startTime);

  const message = capVisible(span.data.message, TRACE_FIELD_CHARS);
  lines.push(`${indent}${prefix} [${span.id}] ${message} ${statusIndicator}`);
  lines.push(`${indent}   Duration: ${duration}`);
  lines.push(`${indent}   Started: ${startTime}`);

  if (span.data.taskSlug) {
    lines.push(`${indent}   Task: ${span.data.taskSlug}`);
  }

  if (span.data.taskPath) {
    lines.push(`${indent}   Path: ${span.data.taskPath}`);
  }

  if (span.data.queueName) {
    lines.push(`${indent}   Queue: ${span.data.queueName}`);
  }

  if (span.data.machinePreset) {
    lines.push(`${indent}   Machine: ${span.data.machinePreset}`);
  }

  if (span.data.workerVersion) {
    lines.push(`${indent}   Worker: ${span.data.workerVersion}`);
  }

  if (span.data.properties && Object.keys(span.data.properties).length > 0) {
    lines.push(
      `${indent}   Properties: ${traceJson(span.data.properties).replace(
        /\n/g,
        "\n" + indent + "     "
      )}`
    );
  }

  if (span.data.output) {
    lines.push(
      `${indent}   Output: ${traceJson(span.data.output).replace(/\n/g, "\n" + indent + "     ")}`
    );
  }

  if (span.data.events && span.data.events.length > 0) {
    lines.push(`${indent}   Events: ${span.data.events.length} events`);
    const maxEvents = 3;
    for (let i = 0; i < Math.min(span.data.events.length, maxEvents); i++) {
      const event = span.data.events[i];
      if (typeof event === "object" && event !== null) {
        const eventStr = traceJson(event).replace(/\n/g, "\n" + indent + "       ");
        lines.push(`${indent}     [${i + 1}] ${eventStr}`);
      }
    }
    if (span.data.events.length > maxEvents) {
      lines.push(`${indent}     ... and ${span.data.events.length - maxEvents} more events`);
    }
  }

  if (span.children && span.children.length > 0) {
    lines.push("");
  }

  if (span.children) {
    span.children.forEach((child, index) => {
      formatSpan(child, lines, depth + 1);
      if (index < span.children.length - 1) {
        lines.push("");
      }
    });
  }
}

const traceJson = (value: unknown) => capVisible(displayJson(value), TRACE_FIELD_CHARS);

function getStatusIndicator(spanData: TraceSpan["data"]): string {
  if (spanData.isCancelled) return "[CANCELLED]";
  if (spanData.isError) return "[ERROR]";
  if (spanData.isPartial) return "[PARTIAL]";
  return "[COMPLETED]";
}

export function formatRunList(runsPage: CursorPageResponse<ListRunResponseItem>): string {
  const lines: string[] = [];

  // Header with count info
  const totalRuns = runsPage.data.length;
  const environment = runsPage.data[0]?.env.name;
  lines.push(
    `Found ${totalRuns} run${totalRuns === 1 ? "" : "s"}${environment === undefined ? "" : ` in ${echo(environment, "run-env")}`}`
  );
  lines.push("");

  if (totalRuns === 0) {
    lines.push("No runs found.");
    return lines.join("\n");
  }

  // Format each run in a compact table-like format
  runsPage.data.forEach((run, index) => {
    lines.push(`${index + 1}. ${formatRunSummary(run)}`);
  });

  // Pagination info
  lines.push("");
  const paginationInfo = [];
  if (runsPage.pagination.previous) {
    paginationInfo.push("\u2190 Previous page available");
  }
  if (runsPage.pagination.next) {
    paginationInfo.push("Next page available \u2192");
  }

  if (paginationInfo.length > 0) {
    lines.push(`Pagination: ${paginationInfo.join(" | ")}`);
    if (runsPage.pagination.next) {
      lines.push(`Next cursor: ${runsPage.pagination.next}`);
    }
    if (runsPage.pagination.previous) {
      lines.push(`Previous cursor: ${runsPage.pagination.previous}`);
    }
  }

  return lines.join("\n");
}

function formatRunSummary(run: ListRunResponseItem): string {
  const parts: string[] = [];

  // Basic info: ID, task, status
  parts.push(`${run.id}`);
  parts.push(echo(run.taskIdentifier, "run-task"));
  parts.push(`${formatStatus(run.status)}`);

  // Timing - show the most relevant time
  let timeInfo = "";
  if (run.finishedAt) {
    timeInfo = `finished ${formatDateTime(run.finishedAt)}`;
  } else if (run.startedAt) {
    timeInfo = `started ${formatDateTime(run.startedAt)}`;
  } else if (run.delayedUntil) {
    timeInfo = `delayed until ${formatDateTime(run.delayedUntil)}`;
  } else {
    timeInfo = `created ${formatDateTime(run.createdAt)}`;
  }
  parts.push(timeInfo);

  // Duration if available
  if (run.durationMs > 0) {
    parts.push(`took ${formatDuration(run.durationMs)}`);
  }

  // Cost if significant
  if (run.costInCents > 0) {
    parts.push(`$${(run.costInCents / 100).toFixed(4)}`);
  }

  // Tags if present
  if (run.tags && run.tags.length > 0) {
    const shown = run.tags.slice(0, 2).map((tag) => quoted(tag, TAG_CHARS));
    const more = run.tags.length > 2 ? `+${run.tags.length - 2}` : "";
    parts.push(`tags:[${fenceUntrusted(shown.join(", "), "run-tags")}${more}]`);
  }

  // Test flag
  if (run.isTest) {
    parts.push("[TEST]");
  }

  // Version if available
  if (run.version) {
    parts.push(`v${run.version}`);
  }

  // Region if available
  if (run.region) {
    parts.push(`region:${run.region}`);
  }

  return parts.join(" | ");
}

function queryResultLines(rows: Record<string, unknown>[]): { head: string[]; body: string[] } {
  const columns = Object.keys(rows[0]!);

  const hasComplex = rows.some((row) =>
    columns.some((col) => {
      const val = row[col];
      return val !== null && typeof val === "object";
    })
  );

  if (hasComplex) {
    return { head: [], body: rows.map((row) => JSON.stringify(row)) };
  }

  const header = columns.join(" | ");
  const separator = columns.map(() => "---").join(" | ");
  const body = rows.map((row) =>
    columns
      .map((col) => {
        const val = row[col];
        return val === null || val === undefined ? "" : String(val);
      })
      .join(" | ")
  );

  return { head: [header, separator], body };
}

/** All rows in one fence, cut at whole rows once the escaped text passes QUERY_RESULT_CHARS. */
export function fencedQueryResults(rows: Record<string, unknown>[], source: string): string {
  if (rows.length === 0) return fenceUntrusted("_No results_", source);
  const { head, body } = queryResultLines(rows);
  const shownHead = head.map(escapeUntrusted);
  const escaped = body.map(escapeUntrusted);
  const { kept } = escaped.reduce(
    (acc, line) =>
      acc.full || acc.chars + line.length + 1 > QUERY_RESULT_CHARS
        ? { ...acc, full: true }
        : { chars: acc.chars + line.length + 1, kept: acc.kept + 1, full: false },
    { chars: shownHead.join("\n").length, kept: 0, full: false }
  );
  const fenced = fenceUntrusted([...shownHead, ...escaped.slice(0, kept)].join("\n"), source);
  if (kept === body.length) return fenced;
  const limit = QUERY_RESULT_CHARS.toLocaleString("en-US");
  return [
    fenced,
    kept === 0
      ? `The first row alone is longer than the ${limit} character limit. Select fewer or shorter columns, then call query again.`
      : `Showing the first ${kept.toLocaleString("en-US")} of ${body.length.toLocaleString("en-US")} rows (cut at ${limit} characters). Add LIMIT or filters, or narrow the time range, then call query again.`,
  ].join("\n");
}

export function formatSpanDetail(span: RetrieveSpanDetailResponseBody): string {
  const lines: string[] = [];

  const statusIndicator = span.isCancelled
    ? "[CANCELLED]"
    : span.isError
      ? "[ERROR]"
      : span.isPartial
        ? "[IN PROGRESS]"
        : "[COMPLETED]";

  lines.push(
    `## Span: ${fenceUntrusted(capVisible(span.message, TRACE_FIELD_CHARS), "span-message")} ${statusIndicator}`
  );
  lines.push(`Span ID: ${span.spanId}`);
  if (span.parentId) lines.push(`Parent ID: ${span.parentId}`);
  lines.push(`Run ID: ${span.runId}`);
  lines.push(`Level: ${span.level}`);
  lines.push(`Started: ${formatDateTime(span.startTime)}`);
  lines.push(`Duration: ${formatDuration(span.durationMs)}`);
  if (span.entityType)
    lines.push(
      `Entity Type: ${fenceUntrusted(capVisible(span.entityType, SPAN_FIELD_CHARS), "span-entity")}`
    );

  if (span.ai) {
    lines.push("");
    lines.push("### AI Details");
    lines.push(
      `Model: ${fenceUntrusted(capVisible(String(span.ai.model), SPAN_FIELD_CHARS), "span-ai")}`
    );
    lines.push(
      `Provider: ${fenceUntrusted(capVisible(String(span.ai.provider), SPAN_FIELD_CHARS), "span-ai")}`
    );
    lines.push(
      `Operation: ${fenceUntrusted(capVisible(String(span.ai.operationName), SPAN_FIELD_CHARS), "span-ai")}`
    );
    lines.push(
      `Tokens: ${span.ai.inputTokens} in / ${span.ai.outputTokens} out (${span.ai.totalTokens} total)`
    );
    if (span.ai.cachedTokens) {
      lines.push(`Cached tokens: ${span.ai.cachedTokens}`);
    }
    if (span.ai.reasoningTokens) {
      lines.push(`Reasoning tokens: ${span.ai.reasoningTokens}`);
    }
    if (span.ai.totalCost !== undefined) {
      lines.push(`Cost: $${span.ai.totalCost.toFixed(6)}`);
      if (span.ai.inputCost !== undefined && span.ai.outputCost !== undefined) {
        lines.push(
          `  Input: $${span.ai.inputCost.toFixed(6)}, Output: $${span.ai.outputCost.toFixed(6)}`
        );
      }
    }
    if (span.ai.tokensPerSecond !== undefined) {
      lines.push(`Speed: ${span.ai.tokensPerSecond} tokens/sec`);
    }
    if (span.ai.msToFirstChunk !== undefined) {
      lines.push(`Time to first chunk: ${span.ai.msToFirstChunk.toFixed(0)}ms`);
    }
    if (span.ai.finishReason) {
      lines.push(
        `Finish reason: ${fenceUntrusted(capVisible(String(span.ai.finishReason), SPAN_FIELD_CHARS), "span-ai")}`
      );
    }
    if (span.ai.responseText) {
      lines.push("");
      lines.push("### AI Response");
      lines.push(...cutLines("AI response", span.ai.responseText, "span-ai-response"));
    }
  }

  if (span.properties && Object.keys(span.properties).length > 0) {
    lines.push("");
    lines.push("### Properties");
    lines.push(...cutLines("Properties", displayJson(span.properties), "span-properties"));
  }

  if (span.events && span.events.length > 0) {
    lines.push("");
    lines.push(`### Events (${span.events.length})`);
    const maxEvents = 10;
    const events: string[] = [];
    for (let i = 0; i < Math.min(span.events.length, maxEvents); i++) {
      const event = span.events[i];
      if (typeof event === "object" && event !== null) {
        events.push(displayJson(event));
      }
    }
    if (events.length > 0) {
      lines.push(...cutLines("Events", events.join("\n"), "span-events"));
    }
    if (span.events.length > maxEvents) {
      lines.push(`... and ${span.events.length - maxEvents} more events`);
    }
  }

  if (span.triggeredRuns && span.triggeredRuns.length > 0) {
    lines.push("");
    lines.push("### Triggered Runs");
    const bound = RUN_DETAILS_RESULT_CHARS - SPAN_RESULT_MARGIN_CHARS;
    const rows = span.triggeredRuns.map(
      (run) =>
        `- ${run.runId} (${fenceUntrusted(capVisible(run.taskIdentifier, SPAN_FIELD_CHARS), "run-task")}) - ${renderRunStatus(run.status, "span-run-status", 64)}`
    );
    const sizes = rows.reduce<number[]>(
      (acc, row) => [...acc, (acc.at(-1) ?? lines.join("\n").length) + row.length + 1],
      []
    );
    const kept = sizes.filter((size) => size <= bound).length;
    lines.push(
      ...rows.slice(0, kept),
      ...(kept < rows.length ? [`... and ${rows.length - kept} more triggered runs`] : [])
    );
  }

  return lines.join("\n");
}
