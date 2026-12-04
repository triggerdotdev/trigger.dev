export type McpErrorKind =
  | "missing_project"
  | "project_unavailable"
  | "token_failed"
  | "alerts_not_enabled"
  | "profile_fixed"
  | "error";

export function kindedError(kind: McpErrorKind, message: string): Error {
  const error = new Error(message);
  kindedErrors.set(error, kind);
  return error;
}

const kindedErrors = new WeakMap<object, McpErrorKind>();

const markedResults = new WeakMap<object, McpErrorKind>();

export function markErrorKind<T extends object>(result: T, kind: McpErrorKind): T {
  markedResults.set(result, kind);
  return result;
}

export function errorKindOfThrown(error: unknown): McpErrorKind {
  return (typeof error === "object" && error && kindedErrors.get(error)) || "error";
}

export function errorKindOfResult(result: object | undefined): McpErrorKind {
  return (result && markedResults.get(result)) || "error";
}
