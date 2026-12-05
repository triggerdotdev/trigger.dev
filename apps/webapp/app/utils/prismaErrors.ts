import { Prisma, type PrismaClient, isPrismaKnownError } from "@trigger.dev/database";
import { logger } from "~/services/logger.server";

// Minimal structural logger so this stays decoupled from the concrete Logger
// (and lets tests pass a capturing logger).
type LogFn = (message: string, fields?: Record<string, unknown>) => void;
type ErrorLogger = { error: LogFn };

// Prisma connectivity / infrastructure error codes — engine- and
// connection-level failures, not query- or validation-level ones. When the
// database is unreachable, Prisma 6.x throws a PrismaClientKnownRequestError
// carrying one of these codes (e.g. P1001 "Can't reach database server").
const INFRASTRUCTURE_PRISMA_CODES = new Set([
  "P1001", // Can't reach database server
  "P1002", // Database server reached but timed out
  "P1008", // Operations timed out
  "P1017", // Server has closed the connection
]);

/**
 * True when Prisma refused a Json value from the caller for being nested too deeply. Its query
 * engine rejects JSON nested past about 120 levels ("recursion limit exceeded"), and deeper still
 * (a few thousand levels) its argument serializer overflows the stack. Neither writes anything.
 */
export function isJsonTooDeeplyNestedError(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    return (
      error.code === "InvalidArg" &&
      /recursion limit exceeded at line \d+ column \d+$/.test(error.message)
    );
  }
  return error instanceof RangeError && error.message === "Maximum call stack size exceeded";
}

/**
 * True when Prisma failed to serialize one of the caller's Json `values` because an object in it
 * carries decimal.js's tag (`"toStringTag": "[object Decimal]"`): Prisma takes the object for a
 * Decimal, and calling its missing `toFixed` throws a TypeError. Nothing is written. Walks every
 * value in full, so call it only after a write failed.
 */
export function isDecimalTagError(error: unknown, ...values: unknown[]): boolean {
  return error instanceof TypeError && someNested(values, isDecimalTagged);
}

// The webapp's client has query extensions, so Prisma deep-clones the arguments first, and the
// clone takes a tagged object for a Decimal at any depth, "$type" subtrees included.
function isDecimalTagged(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>).toStringTag === "[object Decimal]"
  );
}

/**
 * True when `test` holds for any of `roots`, or for any item, own key or own value nested under
 * them; stops at the first match. Array indexes are not tested as keys. Iterative, so a deep value
 * can't overflow the stack, and only objects are queued, so a long array of primitives allocates
 * nothing.
 */
function someNested(roots: unknown[], test: (value: unknown) => boolean): boolean {
  const pending: object[] = [];
  for (const root of roots) {
    if (test(root)) return true;
    if (typeof root === "object" && root !== null) pending.push(root);
  }
  while (pending.length > 0) {
    const node = pending.pop()!;
    if (Array.isArray(node)) {
      // oxlint-disable-next-line typescript/prefer-for-of -- An indexed loop is about 4x faster on a long array of primitives.
      for (let i = 0; i < node.length; i++) {
        const item: unknown = node[i];
        if (test(item)) return true;
        if (typeof item === "object" && item !== null) pending.push(item);
      }
      continue;
    }
    const record = node as Record<string, unknown>;
    // for...in reaches an own "__proto__" key (JSON.parse and Prisma's clone both make one), and
    // the own property shadows the accessor when read back.
    for (const key in record) {
      if (!Object.hasOwn(record, key)) continue;
      if (test(key)) return true;
      const item = record[key];
      if (test(item)) return true;
      if (typeof item === "object" && item !== null) pending.push(item);
    }
  }
  return false;
}

// Postgres refuses a NUL character in jsonb (22P05) and in text (22021); Prisma reports either as
// an unknown request error carrying the code.
const NUL_REFUSED = /PostgresError \{ code: "(22P05|22021)"/;
// The query engine's JSON parser refuses a lone UTF-16 surrogate in the request before any SQL.
const LONE_SURROGATE_REFUSED =
  /lone leading surrogate in hex escape|unexpected end of hex escape|invalid unicode code point/;
const UNSTORABLE_CHARACTER = /\u0000|\p{Cs}/u;

export const UNSTORABLE_TEXT_MESSAGE =
  "Request contains a NUL character or an unpaired surrogate, which can't be stored";

// By name as well: the run-ops client's errors are instances of its own generated classes.
function isPrismaErrorNamed(error: unknown, name: string): error is Error & { code?: unknown } {
  return error instanceof Error && error.name === name;
}

/**
 * True when Postgres or Prisma refused text the caller sent: a NUL character, or a lone UTF-16
 * surrogate. Nothing is written.
 */
export function isUnstorableTextError(error: unknown): boolean {
  if (
    error instanceof Prisma.PrismaClientUnknownRequestError ||
    isPrismaErrorNamed(error, "PrismaClientUnknownRequestError")
  ) {
    return NUL_REFUSED.test(error.message);
  }
  if (
    error instanceof Prisma.PrismaClientKnownRequestError ||
    isPrismaErrorNamed(error, "PrismaClientKnownRequestError")
  ) {
    return error.code === "InvalidArg" && LONE_SURROGATE_REFUSED.test(error.message);
  }
  return false;
}

/** The same refusal, from the message of Prisma's error log event. */
export function isUnstorableTextMessage(message: string): boolean {
  return NUL_REFUSED.test(message) || LONE_SURROGATE_REFUSED.test(message);
}

/**
 * True when a string or key anywhere in `values` has a NUL character or a lone surrogate. Walks
 * every value in full, so call it only after a write failed.
 */
export function hasUnstorableText(...values: unknown[]): boolean {
  return someNested(values, isUnstorableString);
}

function isUnstorableString(value: unknown): boolean {
  return typeof value === "string" && UNSTORABLE_CHARACTER.test(value);
}

/**
 * True when `error` is a Prisma infrastructure/connectivity failure (DB
 * unreachable, timed out, connection dropped) rather than a query- or
 * validation-level error.
 *
 * These errors carry internal infrastructure detail (e.g. the database
 * hostname) in their `.message`, so they must never be surfaced to API
 * clients — callers should let them propagate to the generic 5xx handler
 * (which both scrubs the message and is retryable by the SDK) instead of
 * folding `.message` into a client-facing error.
 */
const CONNECTIVITY_ERRNO = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "ETIMEDOUT",
  "ECONNRESET",
  "EHOSTUNREACH",
  "EPIPE",
]);
const CONNECTIVITY_MESSAGE =
  /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|EHOSTUNREACH|database not reachable|can't reach database|connection terminated|server has closed the connection|timed out fetching a new connection/i;

export function looksLikeConnectivityError(error: unknown): boolean {
  const e = error as { code?: unknown; message?: unknown };
  if (typeof e?.code === "string" && CONNECTIVITY_ERRNO.has(e.code)) {
    return true;
  }
  return typeof e?.message === "string" && CONNECTIVITY_MESSAGE.test(e.message);
}

export function isInfrastructureError(error: unknown): boolean {
  if (
    error instanceof Prisma.PrismaClientInitializationError ||
    error instanceof Prisma.PrismaClientRustPanicError ||
    error instanceof Prisma.PrismaClientUnknownRequestError
  ) {
    return true;
  }

  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (INFRASTRUCTURE_PRISMA_CODES.has(error.code)) {
      return true;
    }
    return error.code === "P2010" && looksLikeConnectivityError(error);
  }

  return looksLikeConnectivityError(error);
}

// One-shot marker so a single infra error is logged exactly once: the client
// extension (statement level) tags it, and the $transaction-boundary loggers
// skip a tagged error rather than logging the same failure a second time.
const INFRA_ERROR_LOGGED: unique symbol = Symbol("prismaInfraErrorLogged");

function markInfraErrorLogged(error: unknown): void {
  if (typeof error !== "object" || error === null) {
    return;
  }
  try {
    // Non-enumerable so error-spreads/serializers can't copy the marker onto a
    // different error; try/catch so a frozen error object can't make this throw
    // and mask the original error as it propagates out of the catch.
    Object.defineProperty(error, INFRA_ERROR_LOGGED, {
      value: true,
      enumerable: false,
      configurable: true,
      writable: true,
    });
  } catch {
    // best-effort: a sealed/frozen error simply won't be deduped.
  }
}

export function infraErrorAlreadyLogged(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as Record<symbol, unknown>)[INFRA_ERROR_LOGGED] === true
  );
}

// Logs infrastructure failures (P1xxx-class, see isInfrastructureError) and
// rethrows the ORIGINAL error: callers branch on error.code, and this fires
// per-statement inside transactions, so converting it would break that.
export function captureInfrastructureErrors<T extends PrismaClient>(
  client: T,
  log: ErrorLogger & { warn: LogFn } = logger
): T {
  return client.$extends({
    name: "infrastructure-error-capture",
    query: {
      $allOperations: async ({ model, operation, args, query }) => {
        try {
          return await query(args);
        } catch (error) {
          if (isInfrastructureError(error)) {
            // A NUL from the caller is answered with a 400, not a database failure.
            const level = isUnstorableTextError(error) ? "warn" : "error";
            log[level]("prisma infrastructure error", {
              model,
              operation,
              code: error instanceof Prisma.PrismaClientKnownRequestError ? error.code : undefined,
              meta: error instanceof Prisma.PrismaClientKnownRequestError ? error.meta : undefined,
              message: error instanceof Error ? error.message : String(error),
              stack: error instanceof Error ? error.stack : undefined,
            });
            markInfraErrorLogged(error);
          }

          throw error;
        }
      },
    },
  }) as unknown as T;
}

// Logs infrastructure errors that reach the $transaction boundary WITHOUT a
// Prisma error code (e.g. PrismaClientInitializationError). Coded errors there
// are already logged by transac()'s callback, and errors that bubbled up from a
// statement were already logged (and tagged) by the client extension — both are
// skipped here to avoid double-logging. Returns whether it logged.
export function logTransactionInfrastructureError(
  error: unknown,
  log: ErrorLogger = logger
): boolean {
  if (
    !isInfrastructureError(error) ||
    isPrismaKnownError(error) ||
    infraErrorAlreadyLogged(error)
  ) {
    return false;
  }

  log.error("prisma.$transaction infrastructure error", {
    message: error instanceof Error ? error.message : String(error),
    name: error instanceof Error ? error.name : undefined,
    stack: error instanceof Error ? error.stack : undefined,
  });

  return true;
}

// Replaces a Prisma infrastructure error's message (which carries the DB
// hostname) with a generic one before it reaches an API client. Any other
// error's message is returned unchanged. Status codes/headers are unaffected.
export function clientSafeErrorMessage(error: Error): string {
  return isInfrastructureError(error) ? "Internal Server Error" : error.message;
}
