import { getEnvVar } from "../utils/getEnv.js";

// Wire names, fixed once released. Each is defined once per package under the same name: here,
// in the CLI's `entryPoints/telemetryTokenEnv.ts`, and in the webapp's `v3/otlpIngest/`.

/**
 * The variable a task process keeps its telemetry token in. The token proves which run the
 * process is executing to whatever receives its telemetry, and nothing else: it is not an API
 * credential. It is short-lived, so the runner replaces the variable's value before the token
 * expires and before a restored run continues.
 */
const TELEMETRY_TOKEN_ENV_KEY = "TRIGGER_TELEMETRY_TOKEN";

/**
 * Where a process that has no telemetry token finds its environment's long-lived token, both set
 * again by the runner for every attempt: the resource attributes variable for a development
 * attempt, the standard OTLP headers variable for a deployed one.
 */
const RESOURCE_ATTRIBUTES_ENV_KEY = "TRIGGER_OTEL_RESOURCE_ATTRIBUTES";
export const ENVIRONMENT_TOKEN_ATTRIBUTE = "$trigger.ingest_token";
const OTLP_HEADERS_ENV_KEY = "OTEL_EXPORTER_OTLP_HEADERS";

/** The request header the token travels in, as `Bearer <token>`. */
export const INGEST_TOKEN_HEADER = "x-trigger-ingest-token";

// A token this close to its expiry would be refused by the time the request arrives.
const EXPIRY_MARGIN_MS = 5_000;
// The worker gives a flush 5 s at a suspend and at cleanup. One export can wait twice for the
// same token (expired before it is sent, then refused), so two waits must fit in that with room
// for the requests. A runner that is going to replace the token does so within one heartbeat
// round trip, well under this.
const DEFAULT_WAIT_MS = 2_000;
const POLL_INTERVAL_MS = 100;
// An expired token is said to the runner again because the heartbeat the first notice asked for
// can fail (a restored machine whose network is still coming back), and the next scheduled
// heartbeat is up to 30 s away. Three notices cover the first 10 s. After that the scheduled
// heartbeats carry the same report, so a replacement arrives whenever one can be had, and a token
// that nothing will replace costs the runner no more than these.
const EXPIRED_NOTICE_INTERVAL_MS = 5_000;
const EXPIRED_NOTICES_PER_TOKEN = 3;

type TelemetryTokenHeadersOptions = {
  /** Reads the current token. Defaults to the process environment. */
  read?: () => string | undefined;
  /**
   * Reads the environment's long-lived token, sent when there is no telemetry token. Defaults to
   * the process environment.
   */
  readEnvironmentToken?: () => string | undefined;
  now?: () => number;
  /** How long an export waits for a replacement when the current token has expired. */
  waitMs?: number;
  pollIntervalMs?: number;
  /**
   * Called when an export finds the current token expired, before it waits for a replacement: at
   * most `EXPIRED_NOTICES_PER_TOKEN` times for each token, `EXPIRED_NOTICE_INTERVAL_MS` apart. A
   * worker uses it to ask its runner for a replacement right away.
   */
  onExpired?: () => void;
};

/**
 * Returns a function for an OTLP exporter's `headers` option. The exporter calls it for every
 * export, so each request carries the token that is current at that moment and a replaced token
 * is picked up without rebuilding the exporter.
 *
 * When the current token has expired (a process that was suspended and has just been restored,
 * say), the export waits a bounded time for the runner to install a replacement, so the first
 * export after a restore is sent with a token that is still valid. It waits at most once for each
 * token: after a wait ends without a replacement, exports with that token go out at once.
 *
 * Without a telemetry token it sends the environment's long-lived token, read for every export
 * too. A task process serves one attempt after another, and an attempt can arrive without a
 * telemetry token after one that had it: the exporter must then stop sending the earlier
 * attempt's token, which it would otherwise keep from the headers variable it read when it was
 * built. With neither token it sends the header with an empty value, for the same reason.
 */
export function telemetryTokenHeaders(
  options: TelemetryTokenHeadersOptions = {}
): () => Promise<Record<string, string>> {
  const read = options.read ?? (() => getEnvVar(TELEMETRY_TOKEN_ENV_KEY));
  const now = options.now ?? Date.now;
  const pollIntervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS;
  const waitMs = options.waitMs ?? DEFAULT_WAIT_MS;
  const readEnvironmentToken = options.readEnvironmentToken ?? environmentTokenReader();
  const withoutTelemetryToken = (): Record<string, string> => {
    const environmentToken = readEnvironmentToken();
    // The empty value overrides the token OpenTelemetry merged in from OTEL_EXPORTER_OTLP_HEADERS
    // when the exporter was built, which may be an earlier attempt's.
    return { [INGEST_TOKEN_HEADER]: environmentToken ? `Bearer ${environmentToken}` : "" };
  };

  let lastParsed: { token: string; expiresAtMs: number | undefined } | undefined;
  const expiresAtMs = (token: string) => {
    if (lastParsed?.token !== token) {
      lastParsed = { token, expiresAtMs: telemetryTokenExpiresAtMs(token) };
    }
    return lastParsed.expiresAtMs;
  };
  const isExpired = (token: string) => {
    const expiry = expiresAtMs(token);
    return expiry !== undefined && expiry - now() <= EXPIRY_MARGIN_MS;
  };

  // The notices given for the token that expired last.
  let noticed: { token: string; count: number; lastAt: number } | undefined;
  const noticeExpired = (token: string) => {
    if (!options.onExpired) return;
    if (noticed?.token !== token) noticed = { token, count: 0, lastAt: -Infinity };
    if (noticed.count >= EXPIRED_NOTICES_PER_TOKEN) return;
    if (now() - noticed.lastAt < EXPIRED_NOTICE_INTERVAL_MS) return;
    noticed.count++;
    noticed.lastAt = now();
    try {
      options.onExpired();
    } catch {
      // Asking for a replacement must never fail an export.
    }
  };

  // The token a wait already ended on without a replacement.
  let gaveUpOn: string | undefined;

  return async (): Promise<Record<string, string>> => {
    let token = read();
    if (!token) return withoutTelemetryToken();

    if (isExpired(token)) {
      noticeExpired(token);
      if (token === gaveUpOn) return { [INGEST_TOKEN_HEADER]: `Bearer ${token}` };

      const deadline = now() + waitMs;
      while (now() < deadline) {
        await sleep(pollIntervalMs);
        const current = read();
        if (!current) return withoutTelemetryToken();
        if (current !== token) {
          token = current;
          if (!isExpired(token)) break;
        }
      }
      if (isExpired(token)) gaveUpOn = token;
    }

    return { [INGEST_TOKEN_HEADER]: `Bearer ${token}` };
  };
}

type ExportOutcome = { code: number; error?: Error };
type RefusableExporter<Items> = {
  export(items: Items, resultCallback: (result: ExportOutcome) => void): void;
};

/**
 * Makes an OTLP exporter send an export again, once, when the receiver refused it as
 * unauthenticated (401) and the runner then installs a replacement token within the wait. It
 * waits at most once for each token: once a wait ends without a replacement, later refusals of
 * that token are reported at once.
 *
 * This is what keeps the first export after a restore when the process can't tell from its own
 * clock that its token has expired: a restored machine's clock can still read the time of the
 * snapshot. The receiver's refusal says it instead. An exporter with no telemetry token, and any
 * other failure, behaves as before.
 */
export function retryExportRefusedForToken<Items, Exporter extends RefusableExporter<Items>>(
  exporter: Exporter,
  options: Pick<TelemetryTokenHeadersOptions, "read" | "now" | "waitMs" | "pollIntervalMs"> = {}
): Exporter {
  const read = options.read ?? (() => getEnvVar(TELEMETRY_TOKEN_ENV_KEY));
  const now = options.now ?? Date.now;
  const pollIntervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS;
  const waitMs = options.waitMs ?? DEFAULT_WAIT_MS;
  const send = exporter.export.bind(exporter);
  let gaveUpOn: string | undefined;

  const replaced = async (sentWith: string) => {
    if (sentWith === gaveUpOn) return false;
    const deadline = now() + waitMs;
    for (;;) {
      const current = read();
      if (current && current !== sentWith) return true;
      if (now() >= deadline) {
        gaveUpOn = sentWith;
        return false;
      }
      await sleep(pollIntervalMs);
    }
  };

  exporter.export = (items, resultCallback) => {
    const sentWith = read();
    if (!sentWith) return send(items, resultCallback);

    let done!: () => void;
    const settled = new Promise<void>((resolve) => (done = resolve));
    exportsInFlight.add(settled);
    void settled.then(() => exportsInFlight.delete(settled));
    const finish = (result: ExportOutcome) => {
      done();
      resultCallback(result);
    };

    try {
      send(items, (result) => {
        if (!isUnauthenticated(result)) return finish(result);

        replaced(sentWith).then(
          (retry) => (retry ? send(items, finish) : finish(result)),
          () => finish(result)
        );
      });
    } catch (error) {
      // An exporter can throw before sending, e.g. on a log body it can't serialize. The
      // processor that called this handles that, as it would without the wrapper.
      done();
      throw error;
    }
  };

  return exporter;
}

// Exports sent with a telemetry token whose final outcome, after any retry, isn't known yet.
const exportsInFlight = new Set<Promise<void>>();

/**
 * Resolves once every export sent with a telemetry token so far has reported its final outcome,
 * including a retry after a refusal. A simple (unbatched) processor's flush doesn't wait for
 * exports it already started, so a flush waits here too, or a retry still waiting for a new token
 * is lost when the process is stopped after the flush.
 */
export async function exportsWithTokenSettled(): Promise<void> {
  await Promise.all(exportsInFlight);
}

// The OTLP exporters report a refused request as an error whose `code` is the HTTP status.
function isUnauthenticated(result: ExportOutcome): boolean {
  return result.code !== 0 && (result.error as { code?: unknown } | undefined)?.code === 401;
}

/**
 * Reads the environment token from the resource attributes variable, or else from the token
 * header in the OTLP headers variable, parsing each value once.
 */
function environmentTokenReader(): () => string | undefined {
  const fromResource = cachedParse(RESOURCE_ATTRIBUTES_ENV_KEY, (serialized) => {
    try {
      const token: unknown = JSON.parse(serialized)?.[ENVIRONMENT_TOKEN_ATTRIBUTE];
      return typeof token === "string" && token ? token : undefined;
    } catch {
      // A value that isn't JSON carries no token.
      return undefined;
    }
  });
  const fromHeaders = cachedParse(OTLP_HEADERS_ENV_KEY, tokenFromOtlpHeaders);

  return () => fromResource() ?? fromHeaders();
}

function cachedParse(
  key: string,
  parse: (value: string) => string | undefined
): () => string | undefined {
  let last: { value: string; token: string | undefined } | undefined;

  return () => {
    const value = getEnvVar(key);
    if (!value) return undefined;
    if (last?.value !== value) last = { value, token: parse(value) };
    return last.token;
  };
}

// `name=value` pairs separated by commas, percent-encoded; the token's value is `Bearer <token>`.
function tokenFromOtlpHeaders(value: string): string | undefined {
  for (const entry of value.split(",")) {
    const separator = entry.indexOf("=");
    if (separator === -1) continue;
    try {
      const name = decodeURIComponent(entry.slice(0, separator).trim()).toLowerCase();
      if (name !== INGEST_TOKEN_HEADER) continue;
      const header = decodeURIComponent(entry.slice(separator + 1).trim());
      const token = header.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : header;
      return token || undefined;
    } catch {
      continue;
    }
  }
  return undefined;
}

/** The token's `exp` in milliseconds. Not verification: it only reads timing. */
function telemetryTokenExpiresAtMs(token: string): number | undefined {
  const payload = token.split(".")[1];
  if (!payload) return undefined;

  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return typeof claims?.exp === "number" ? claims.exp * 1_000 : undefined;
  } catch {
    return undefined;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    // Never keep the process alive only to wait for a token.
    setTimeout(resolve, ms).unref?.();
  });
}
