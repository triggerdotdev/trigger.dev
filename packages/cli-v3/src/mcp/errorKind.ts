import { ApiError } from "@trigger.dev/core/v3";
import { toolsMetadata } from "./config.js";

export type McpErrorKind =
  | "missing_project"
  | "project_unavailable"
  | "token_failed"
  | "alerts_not_enabled"
  | "profile_fixed"
  | "rate_limited"
  | "concurrency_limit"
  | "server_error"
  | "query_failed"
  | "error";

export function kindedError(kind: McpErrorKind, message: string): Error {
  return withErrorKind(new Error(message), kind);
}

function withErrorKind<T extends object>(error: T, kind: McpErrorKind): T {
  kindedErrors.set(error, kind);
  return error;
}

const kindedErrors = new WeakMap<object, McpErrorKind>();

const markedResults = new WeakMap<object, McpErrorKind>();

export function markErrorKind<T extends object>(result: T, kind: McpErrorKind): T {
  markedResults.set(result, kind);
  return result;
}

const QUERY_TOOLS: ReadonlySet<string> = new Set([
  toolsMetadata.query.name,
  toolsMetadata.run_dashboard_query.name,
]);

// The API rate limiter's 429 body carries numeric limit fields; a query concurrency refusal does not.
function errorKindOfApiError(error: ApiError): McpErrorKind {
  const { status, body } = error;
  if (status === 429) {
    const limited = typeof (body as { reset?: unknown } | undefined)?.reset === "number";
    return limited || typeof body !== "object" || !body ? "rate_limited" : "concurrency_limit";
  }
  if (status !== undefined && status >= 500) return "server_error";
  if (status === 400 || status === 422) return "query_failed";
  return "error";
}

export function errorKindOfThrown(error: unknown, tool?: string): McpErrorKind {
  if (typeof error === "object" && error) {
    const kinded = kindedErrors.get(error);
    if (kinded) return kinded;
  }
  return error instanceof ApiError && tool && QUERY_TOOLS.has(tool)
    ? errorKindOfApiError(error)
    : "error";
}

export function errorKindOfResult(result: object | undefined): McpErrorKind {
  return (result && markedResults.get(result)) || "error";
}
