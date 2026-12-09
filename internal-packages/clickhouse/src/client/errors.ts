type ErrorContext = Record<string, unknown>;

abstract class BaseError<TContext extends ErrorContext = ErrorContext> extends Error {
  public abstract readonly retry: boolean;
  public readonly cause: BaseError | undefined;
  public readonly context: TContext | undefined;
  public readonly message: string;
  public abstract readonly name: string;

  constructor(opts: { message: string; cause?: BaseError; context?: TContext }) {
    super(opts.message);
    this.message = opts.message;
    this.cause = opts.cause;
    this.context = opts.context;
  }

  public toString(): string {
    return `${this.name}: ${this.message} - ${JSON.stringify(
      this.context
    )} - caused by ${this.cause?.toString()}`;
  }
}

export class InsertError extends BaseError {
  public readonly retry = true;
  public readonly name = InsertError.name;
  /**
   * Untruncated ClickHouse error text, kept only so the JSON-parse recovery path
   * can read the `(at row N)` hint that `message` drops. Defined non-enumerable
   * on purpose: ClickHouse embeds a snippet of the offending row in its parse
   * errors, so this must not reach structured logs or error reporting, both of
   * which serialize own enumerable properties. Direct reads still work.
   */
  declare readonly rawMessage?: string;
  /**
   * The underlying ClickHouse error type (e.g. `NO_SUCH_COLUMN_IN_TABLE`) when the failure came
   * from ClickHouse rejecting the insert, else undefined. Mirrors `QueryError`, so callers can
   * tell a schema mismatch from a transient fault without parsing the message.
   */
  public readonly clickhouseErrorType?: string;
  constructor(message: string, options?: { rawMessage?: string; clickhouseErrorType?: string }) {
    super({
      message,
    });
    this.clickhouseErrorType = options?.clickhouseErrorType;
    Object.defineProperty(this, "rawMessage", {
      value: options?.rawMessage,
      enumerable: false,
    });
  }
}
/** Full server error text for in-process checks only; never log it. */
export function insertErrorServerText(error: unknown): string {
  if (typeof error !== "object" || error === null) return String(error ?? "");

  const { rawMessage, message } = error as { rawMessage?: unknown; message?: unknown };
  if (typeof rawMessage === "string" && rawMessage.length > 0) return rawMessage;

  return typeof message === "string" ? message : "";
}

/** The ClickHouse error type an `InsertError` carries, if any. */
export function insertErrorType(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const { clickhouseErrorType } = error as { clickhouseErrorType?: unknown };
  return typeof clickhouseErrorType === "string" ? clickhouseErrorType : undefined;
}

export class QueryError extends BaseError<{ query: string }> {
  public readonly retry = true;
  public readonly name = QueryError.name;
  /**
   * The underlying ClickHouse error type (e.g. `TIMEOUT_EXCEEDED`) when the failure came from
   * ClickHouse rejecting the query, else undefined. Lets callers distinguish a query that hit a
   * server-side resource limit from an unexpected failure.
   */
  public readonly clickhouseErrorType?: string;
  constructor(message: string, context: { query: string }, clickhouseErrorType?: string) {
    super({
      message,
      context,
    });
    this.clickhouseErrorType = clickhouseErrorType;
  }
}

/**
 * ClickHouse error types raised when a query exceeds a server-side resource limit
 * (`max_execution_time`, `max_memory_usage`, etc.). These mean the caller's query was too
 * expensive, not a service fault, so callers can turn them into an actionable 4xx.
 */
const CLICKHOUSE_RESOURCE_LIMIT_ERROR_TYPES = new Set([
  "MEMORY_LIMIT_EXCEEDED",
  "TIMEOUT_EXCEEDED",
  "TOO_SLOW",
  "TOO_MANY_ROWS",
  "TOO_MANY_BYTES",
  "TOO_MANY_ROWS_OR_BYTES",
]);

export function isClickhouseResourceLimitError(error: unknown): boolean {
  return (
    error instanceof QueryError &&
    error.clickhouseErrorType !== undefined &&
    CLICKHOUSE_RESOURCE_LIMIT_ERROR_TYPES.has(error.clickhouseErrorType)
  );
}

/**
 * ClickHouse error types that mean the SQL itself is wrong. Only treated as the
 * caller's fault when the query was written by the caller — the same error on a
 * query we generated is our bug and has to keep alerting.
 */
export const CLICKHOUSE_INVALID_SQL_ERROR_TYPES = new Set([
  "NOT_AN_AGGREGATE",
  "ILLEGAL_AGGREGATION",
  "UNKNOWN_IDENTIFIER",
  "UNKNOWN_FUNCTION",
  "UNKNOWN_TABLE",
  "AMBIGUOUS_COLUMN_NAME",
  "MULTIPLE_EXPRESSIONS_FOR_ALIAS",
  "SYNTAX_ERROR",
  "BAD_ARGUMENTS",
  "TYPE_MISMATCH",
  "NO_COMMON_TYPE",
  "ILLEGAL_TYPE_OF_ARGUMENT",
  "ILLEGAL_COLUMN",
  "CANNOT_CONVERT_TYPE",
  "CANNOT_PARSE_TEXT",
  "CANNOT_PARSE_NUMBER",
  "CANNOT_PARSE_DATE",
  "CANNOT_PARSE_DATETIME",
  "CANNOT_PARSE_INPUT_ASSERTION_FAILED",
]);

const invalidQueryErrors = new WeakSet<object>();

export function markInvalidQueryError<T extends QueryError>(error: T): T {
  invalidQueryErrors.add(error);
  return error;
}

/** True when the failure is positively the caller's bad input, not an outage or internal fault. */
export function isInvalidQueryError(error: unknown): boolean {
  return (
    error instanceof QueryError &&
    (invalidQueryErrors.has(error) ||
      (error.clickhouseErrorType !== undefined &&
        CLICKHOUSE_INVALID_SQL_ERROR_TYPES.has(error.clickhouseErrorType)))
  );
}
