import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { AnyRunShape } from "@trigger.dev/core/v3";
import { toolsMetadata } from "../config.js";
import {
  formatRun,
  formatRunList,
  formatRunShape,
  formatRunTrace,
  formatSpanDetail,
  RUN_DETAILS_RESULT_CHARS,
  traceLinesPage,
} from "../formatters.js";
import {
  CommonRunsInput,
  GetRunDetailsInput,
  GetSpanDetailsInput,
  ListRunsInput,
  ReplayRunInput,
  WaitForRunInput,
} from "../schemas.js";
import type { McpContext } from "../context.js";
import { echo, fenceUntrusted, formatStatus } from "../untrusted.js";
import { respondWithError, toolHandler } from "../utils.js";

const MAX_TRACE_PAGE_LINES = 2_000;
const RESULT_MARGIN_CHARS = 1_000;
const MIN_PAGE_CHARS = 300;

/** A json code block whose fence is longer than any backtick run inside the JSON. */
function jsonBlock(value: unknown): string {
  const json = JSON.stringify(value);
  const longest = Math.max(0, ...(json.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}json\n${json}\n${fence}`;
}

type ReadRunInput = {
  runId: string;
  projectRef?: string;
  configPath?: string;
  environment?: "dev" | "staging" | "prod" | "preview";
  branch?: string;
};

const DEV_ONLY_MESSAGE = (environment: string) =>
  `This MCP server is only available for the dev environment. You tried to access the ${environment} environment. Remove the --dev-only flag to access other environments.`;

type ReadTarget =
  | { ok: false; error: CallToolResult }
  | {
      ok: true;
      projectRef: string;
      environment: NonNullable<ReadRunInput["environment"]>;
      branch: string | undefined;
      notes: string[];
    };

/** Project, environment and branch for a read tool; the run id fills in what the call left out. */
async function resolveReadTarget(ctx: McpContext, input: ReadRunInput): Promise<ReadTarget> {
  if (ctx.options.devOnly && input.environment && input.environment !== "dev") {
    return { ok: false, error: respondWithError(DEV_ONLY_MESSAGE(input.environment)) };
  }

  const found = await ctx.getRunTarget(input);
  const environment = input.environment ?? found?.environment ?? "dev";
  const projectRef =
    found?.projectRef ??
    (await ctx.getProjectRef({ projectRef: input.projectRef, cwd: input.configPath }));

  const notes: string[] = [];
  if (found?.projectRef)
    notes.push(`Project: ${echo(projectRef, "project-ref")} (found from the run ID)`);
  if (found?.environment) notes.push(`Environment: ${environment} (found from the run ID)`);
  if (found?.branch)
    notes.push(`Branch: ${echo(found.branch, "branch-name")} (found from the run ID)`);

  return { ok: true, projectRef, environment, branch: input.branch ?? found?.branch, notes };
}

/** Read a page of lines within the line and character budgets. Returns the lines and whether there are more. */
function readLinesPage(
  allLines: string[],
  offset: number,
  limit: number,
  maxChars: number
): { lines: string[]; hasMore: boolean; nextCursor: string | null; cutBySize: boolean } {
  const { lines, end, cutBySize } = traceLinesPage(allLines, offset, limit, maxChars);
  const hasMore = end < allLines.length;

  return {
    lines,
    hasMore,
    nextCursor: hasMore ? String(end) : null,
    cutBySize,
  };
}

export const getRunDetailsTool = {
  name: toolsMetadata.get_run_details.name,
  title: toolsMetadata.get_run_details.title,
  description: toolsMetadata.get_run_details.description,
  inputSchema: GetRunDetailsInput.shape,
  handler: toolHandler(GetRunDetailsInput.shape, async (input, { ctx }) => {
    ctx.logger?.log("calling get_run_details", { input });

    if (input.cursor && !/^\d+$/.test(input.cursor)) {
      return {
        isError: true,
        content: [
          {
            type: "text" as const,
            text: `The cursor is not valid for run ${echo(input.runId, "run-id")}. Call get_run_details without a cursor to start from the first page.`,
          },
        ],
      };
    }

    const target = await resolveReadTarget(ctx, input);
    if (!target.ok) return target.error;
    const { projectRef, environment, branch, notes } = target;

    // A profile switch during the awaits below replaces ctx.traceCache; then skip the cache.
    const traceCache = ctx.traceCache;

    const apiClient = await ctx.getApiClient({
      projectRef,
      environment,
      scopes: [`read:runs:${input.runId}`],
      branch,
    });

    const limit = Math.min(Math.max(input.maxTraceLines, 1), MAX_TRACE_PAGE_LINES);
    const offset = input.cursor ? parseInt(input.cursor, 10) : 0;

    const cacheKey = JSON.stringify([projectRef, environment, branch, input.runId]);
    let fullTrace = ctx.traceCache === traceCache ? traceCache.read(cacheKey) : undefined;

    let formattedRun: string | undefined;
    let runUrl: string | undefined;

    if (fullTrace === undefined) {
      // Fetch and cache the full trace
      const [runResult, traceResult] = await Promise.all([
        apiClient.retrieveRun(input.runId),
        apiClient.retrieveRunTrace(input.runId),
      ]);

      formattedRun = formatRun(runResult);
      runUrl = await ctx.getDashboardUrl(`/projects/v3/${projectRef}/runs/${runResult.id}`);

      // Format the full trace (no line limit — pages are cut below)
      fullTrace = formatRunTrace(traceResult.trace);
      traceCache.store(cacheKey, runResult.status, fullTrace);
    }

    const content: string[] = [...notes];

    // Only include run details on the first page
    if (offset === 0) {
      if (!formattedRun) {
        // Cursor pagination — fetch run details for context
        const runResult = await apiClient.retrieveRun(input.runId);
        formattedRun = formatRun(runResult);
        runUrl = await ctx.getDashboardUrl(`/projects/v3/${projectRef}/runs/${runResult.id}`);
      }

      content.push("## Run Details");
      content.push(formattedRun);
      content.push("");
    }

    const traceLines = fullTrace.split("\n");
    const moreTrace = (cursor: string, cutBySize: boolean) =>
      [
        "",
        `**More trace available.**${cutBySize ? " This page stopped at the size limit." : ""} Call \`get_run_details\` again with these arguments to see the next page:`,
        "",
        jsonBlock({
          runId: input.runId,
          cursor,
          projectRef: input.projectRef,
          configPath: input.configPath,
          environment: input.environment,
          branch: input.branch,
          maxTraceLines: input.maxTraceLines,
        }),
      ].join("\n");
    // Reserve the hint only when the rest does not fit.
    // Its cursor has at most as many digits as the line count.
    const room = RUN_DETAILS_RESULT_CHARS - RESULT_MARGIN_CHARS - content.join("\n").length;
    const budget = room - moreTrace(String(traceLines.length), true).length;
    const whole = readLinesPage(traceLines, offset, limit, room);
    const fitsWhole = room >= MIN_PAGE_CHARS && !whole.hasMore && !whole.cutBySize;

    if (!fitsWhole && budget < MIN_PAGE_CHARS) {
      content.push(`## Run Trace (${traceLines.length} lines)`);
      content.push(
        "The arguments of this call leave no room for trace lines within the size limit. Call get_run_details again with shorter arguments."
      );
    } else {
      const page = fitsWhole ? whole : readLinesPage(traceLines, offset, limit, budget);

      content.push(
        `## Run Trace (lines ${offset + 1}-${offset + page.lines.length} of ${traceLines.length})`
      );
      content.push(fenceUntrusted(page.lines.join("\n"), "run-trace"));

      if (page.nextCursor !== null) {
        content.push(moreTrace(page.nextCursor, page.cutBySize));
      } else if (page.cutBySize) {
        content.push("");
        content.push("This page stopped at the size limit.");
      }
    }

    if (runUrl && offset === 0) {
      content.push("");
      content.push(`[View in dashboard](${runUrl})`);
    }

    return {
      content: [
        {
          type: "text",
          text: content.join("\n"),
        },
      ],
    };
  }),
};

export const getSpanDetailsTool = {
  name: toolsMetadata.get_span_details.name,
  title: toolsMetadata.get_span_details.title,
  description: toolsMetadata.get_span_details.description,
  inputSchema: GetSpanDetailsInput.shape,
  handler: toolHandler(GetSpanDetailsInput.shape, async (input, { ctx }) => {
    ctx.logger?.log("calling get_span_details", { input });

    const target = await resolveReadTarget(ctx, input);
    if (!target.ok) return target.error;
    const { projectRef, environment, branch, notes } = target;

    const apiClient = await ctx.getApiClient({
      projectRef,
      environment,
      scopes: [`read:runs:${input.runId}`],
      branch,
    });

    const spanDetail = await apiClient.retrieveSpan(input.runId, input.spanId);
    const formatted = formatSpanDetail(spanDetail);

    const runUrl = await ctx.getDashboardUrl(`/projects/v3/${projectRef}/runs/${input.runId}`);

    const content = [...notes, formatted];
    if (runUrl) {
      content.push("");
      content.push(`[View run in dashboard](${runUrl})`);
    }

    return {
      content: [{ type: "text", text: content.join("\n") }],
    };
  }),
};

export const waitForRunToCompleteTool = {
  name: toolsMetadata.wait_for_run_to_complete.name,
  title: toolsMetadata.wait_for_run_to_complete.title,
  description: toolsMetadata.wait_for_run_to_complete.description,
  inputSchema: WaitForRunInput.shape,
  handler: toolHandler(WaitForRunInput.shape, async (input, { ctx, signal }) => {
    ctx.logger?.log("calling wait_for_run_to_complete", { input });

    const target = await resolveReadTarget(ctx, input);
    if (!target.ok) return target.error;
    const { projectRef, environment, branch, notes } = target;

    const apiClient = await ctx.getApiClient({
      projectRef,
      environment,
      scopes: [`read:runs:${input.runId}`],
      branch,
    });

    const timeoutMs = input.timeoutInSeconds * 1000;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

    const runSubscription = apiClient.subscribeToRun(input.runId, { signal: combinedSignal });
    const readableStream = runSubscription.getReader();

    let run: AnyRunShape | null = null;
    let timedOut = false;

    try {
      while (true) {
        const { done, value } = await readableStream.read();
        if (done) {
          break;
        }
        run = value;

        if (value.isCompleted) {
          break;
        }
      }
    } catch (error) {
      if (timeoutSignal.aborted) {
        timedOut = true;
      } else {
        throw error;
      }
    }

    if (!run) {
      return respondWithError("Run not found");
    }

    const prefix =
      notes.map((note) => `${note}\n`).join("") +
      (timedOut
        ? `Timed out after ${input.timeoutInSeconds}s. Returning current run state:\n\n`
        : "");

    return {
      content: [{ type: "text", text: prefix + formatRunShape(run) }],
    };
  }),
};

export const cancelRunTool = {
  name: toolsMetadata.cancel_run.name,
  title: toolsMetadata.cancel_run.title,
  description: toolsMetadata.cancel_run.description,
  inputSchema: CommonRunsInput.shape,
  handler: toolHandler(CommonRunsInput.shape, async (input, { ctx }) => {
    ctx.logger?.log("calling cancel_run", { input });

    if (ctx.options.devOnly && input.environment !== "dev") {
      return respondWithError(
        `This MCP server is only available for the dev environment. You tried to access the ${input.environment} environment. Remove the --dev-only flag to access other environments.`
      );
    }

    const projectRef = await ctx.getProjectRef({
      projectRef: input.projectRef,
      cwd: input.configPath,
    });

    const apiClient = await ctx.getApiClient({
      projectRef,
      environment: input.environment,
      scopes: [`write:runs:${input.runId}`, `read:runs:${input.runId}`],
      branch: input.branch,
    });

    await apiClient.cancelRun(input.runId);

    const retrieveResult = await apiClient.retrieveRun(input.runId);

    const runUrl = await ctx.getDashboardUrl(
      `/projects/v3/${projectRef}/runs/${retrieveResult.id}`
    );

    const content = [
      `Run ${retrieveResult.id} canceled.`,
      `Status: ${formatStatus(retrieveResult.status)}`,
      `Task: ${fenceUntrusted(retrieveResult.taskIdentifier, "run-task")}`,
      `[View in dashboard](${runUrl})`,
    ];

    return {
      content: [{ type: "text", text: content.join("\n") }],
    };
  }),
};

export const replayRunTool = {
  name: toolsMetadata.replay_run.name,
  title: toolsMetadata.replay_run.title,
  description: toolsMetadata.replay_run.description,
  inputSchema: ReplayRunInput.shape,
  handler: toolHandler(ReplayRunInput.shape, async (input, { ctx }) => {
    ctx.logger?.log("calling replay_run", { input });

    if (ctx.options.devOnly && input.environment !== "dev") {
      return respondWithError(
        `This MCP server is only available for the dev environment. You tried to access the ${input.environment} environment. Remove the --dev-only flag to access other environments.`
      );
    }

    const projectRef = await ctx.getProjectRef({
      projectRef: input.projectRef,
      cwd: input.configPath,
    });

    const readClient = await ctx.getApiClient({
      projectRef,
      environment: input.environment,
      scopes: [`read:runs:${input.runId}`],
      branch: input.branch,
    });

    const run = await readClient.retrieveRun(input.runId);

    const apiClient = await ctx.getApiClient({
      projectRef,
      environment: input.environment,
      scopes: [
        `read:runs:${input.runId}`,
        `write:runs:${input.runId}`,
        `trigger:tasks:${run.taskIdentifier}`,
      ],
      branch: input.branch,
    });

    const replayed = await apiClient.replayRun(input.runId, {
      payload: input.payload,
      metadata: input.metadata,
      tags: input.tags,
      queue: input.queue,
      concurrencyKey: input.concurrencyKey,
      machine: input.machine,
      version: input.version,
      region: input.region,
      delay: input.delay,
      ttl: input.ttl,
      idempotencyKey: input.idempotencyKey,
      maxAttempts: input.maxAttempts,
      maxDuration: input.maxDuration,
      priority: input.priority,
    });

    const runUrl = await ctx.getDashboardUrl(`/projects/v3/${projectRef}/runs/${replayed.id}`);

    const content = [
      `Run ${input.runId} replayed as ${replayed.id}.`,
      `[View in dashboard](${runUrl})`,
    ];

    return {
      content: [{ type: "text", text: content.join("\n") }],
    };
  }),
};

export const listRunsTool = {
  name: toolsMetadata.list_runs.name,
  title: toolsMetadata.list_runs.title,
  description: toolsMetadata.list_runs.description,
  inputSchema: ListRunsInput.shape,
  handler: toolHandler(ListRunsInput.shape, async (input, { ctx }) => {
    ctx.logger?.log("calling list_runs", { input });

    if (ctx.options.devOnly && input.environment !== "dev") {
      return respondWithError(
        `This MCP server is only available for the dev environment. You tried to access the ${input.environment} environment. Remove the --dev-only flag to access other environments.`
      );
    }

    if (input.cursor !== undefined && input.before !== undefined) {
      return respondWithError("Invalid arguments: pass cursor or before, not both");
    }

    const projectRef = await ctx.getProjectRef({
      projectRef: input.projectRef,
      cwd: input.configPath,
    });

    const apiClient = await ctx.getApiClient({
      projectRef,
      environment: input.environment,
      scopes: ["read:runs"],
      branch: input.branch,
    });

    const $from = typeof input.from === "string" ? new Date(input.from) : undefined;
    const $to = typeof input.to === "string" ? new Date(input.to) : undefined;

    const result = await apiClient.listRuns({
      after: input.cursor,
      before: input.before,
      limit: input.limit,
      status: input.status,
      taskIdentifier: input.taskIdentifier,
      version: input.version,
      tag: input.tag,
      from: $from,
      to: $to,
      period: input.period,
      machine: input.machine,
      region: input.region,
      queue: input.queue ? { type: "custom", name: input.queue } : undefined,
      batch: input.batch,
      schedule: input.schedule,
      bulkAction: input.bulkAction,
    });

    // A previous page comes back oldest first; show it newest first like every other page.
    const formattedRuns = formatRunList(
      input.before ? { ...result, data: [...result.data].reverse() } : result
    );

    return {
      content: [{ type: "text", text: formattedRuns }],
    };
  }),
};
