import type { TaskRunStatus } from "@trigger.dev/database";
import { pipeline, Readable } from "stream";
import { createGzip } from "zlib";
import { env } from "~/env.server";
import type { AuthenticatedEnvironment } from "~/services/apiAuth.server";
import { v3RunPath } from "~/utils/pathBuilder";
import { getTaskEventStoreTableForRun } from "~/v3/taskEventStore.server";
import type { StreamedTraceEvent } from "./eventRepository.types";
import { getEventRepositoryForStore } from "./index.server";
import {
  streamTraceExport,
  type TraceExportContext,
  type TraceExportFormat,
} from "./traceExport.server";
import { getTraceStartTimeEnd } from "./traceInsertedAtBound";

export type RunTraceExportRun = {
  friendlyId: string;
  traceId: string;
  runtimeEnvironmentId: string;
  status: TaskRunStatus;
  createdAt: Date;
  completedAt: Date | null;
  updatedAt: Date;
  taskEventStore: string;
  taskIdentifier: string;
};

type ExportLimits = {
  maxEvents?: number;
  /** Uncompressed bytes; the chunk that would pass it is dropped. */
  maxBytes?: number;
  signal?: AbortSignal;
};

/** Streams a run's trace in the chosen format, one event at a time. */
export async function streamRunTraceExport(
  run: RunTraceExportRun,
  environment: AuthenticatedEnvironment,
  format: TraceExportFormat,
  options: ExportLimits & { includeDebugLogs: boolean; onlyThisRun?: boolean }
): Promise<AsyncIterable<string>> {
  const eventRepository = await getEventRepositoryForStore(
    run.taskEventStore,
    environment.organizationId
  );

  // One row past the cap tells a truncated trace from one of exactly maxEvents.
  const events = eventRepository.streamTraceEvents(
    getTaskEventStoreTableForRun(run),
    run.runtimeEnvironmentId,
    run.traceId,
    run.createdAt,
    getTraceStartTimeEnd(run),
    {
      includeDebugLogs: options.includeDebugLogs,
      limit: options.maxEvents === undefined ? undefined : options.maxEvents + 1,
      runId: options.onlyThisRun ? run.friendlyId : undefined,
      signal: options.signal,
    }
  );

  const context: TraceExportContext = {
    runFriendlyId: run.friendlyId,
    traceId: run.traceId,
    taskIdentifier: run.taskIdentifier,
    runUrl: `${env.APP_ORIGIN}${v3RunPath(
      environment.organization,
      environment.project,
      environment,
      { friendlyId: run.friendlyId }
    )}`,
  };

  return exportTraceEvents(events, format, context, options);
}

/** Renders events until the source ends, a cap is reached or the signal aborts. */
export async function* exportTraceEvents(
  events: AsyncIterable<StreamedTraceEvent>,
  format: TraceExportFormat,
  context: TraceExportContext,
  { maxEvents, maxBytes, signal }: ExportLimits
): AsyncGenerator<string> {
  let truncated: string | undefined;
  async function* bounded() {
    if (signal?.aborted) return;
    const iterator = events[Symbol.asyncIterator]();
    try {
      let count = 0;
      while (true) {
        const next = await untilAborted(iterator.next(), signal);
        if (!next || next.done) return;
        if (count === maxEvents) {
          truncated = `${maxEvents} events`;
          return;
        }
        count++;
        yield next.value;
      }
    } catch (error) {
      if (!signal?.aborted) throw error;
    } finally {
      iterator.return?.()?.catch(() => {});
    }
  }

  let bytes = 0;
  for await (const chunk of streamTraceExport(bounded(), format, context)) {
    bytes += Buffer.byteLength(chunk);
    if (maxBytes !== undefined && bytes > maxBytes) {
      truncated = `${maxBytes} bytes`;
      break;
    }
    yield chunk;
  }
  if (truncated !== undefined) yield truncationFooter(format, truncated);
}

// A read still pending when the request closes must not hold the export open.
function untilAborted<T>(read: Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
  if (!signal) return read;
  read.catch(() => {});
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(undefined);
    signal.addEventListener("abort", onAbort, { once: true });
    read.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}

function truncationFooter(format: TraceExportFormat, cap: string): string {
  const message = `Truncated: this export stops at ${cap}.`;
  return format.name === "jsonl"
    ? `${JSON.stringify({ truncated: true, message })}\n`
    : `\n${message}\n`;
}

// Remix writes the body without backpressure and ignores a closed request, so
// pass an abort signal to the export to stop it; pipeline tears the source down with gzip.
export function streamGzipText(source: string | AsyncIterable<string>, filename: string): Response {
  const readable = typeof source === "string" ? Readable.from([source]) : Readable.from(source);
  const compressedStream = createGzip();
  pipeline(readable, compressedStream, () => {});

  return new Response(compressedStream as any, {
    status: 200,
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Content-Encoding": "gzip",
    },
  });
}
