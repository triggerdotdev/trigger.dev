type ExecutionIdentity = { run: { id: string }; attempt: { number: number } };

// Wire names, defined under the same names in core's `v3/otel/telemetryToken.ts` and the webapp's
// `v3/otlpIngest/`.
const TELEMETRY_TOKEN_ENV_KEY = "TRIGGER_TELEMETRY_TOKEN";
const INGEST_TOKEN_HEADER = "x-trigger-ingest-token";
const OTLP_HEADERS_ENV_KEY = "OTEL_EXPORTER_OTLP_HEADERS";
const RESOURCE_ATTRIBUTES_ENV_KEY = "TRIGGER_OTEL_RESOURCE_ATTRIBUTES";
const ENVIRONMENT_TOKEN_ATTRIBUTE = "$trigger.ingest_token";

/**
 * Installs a refreshed telemetry token, under the same rule as the run token. The SDK's exporters
 * read the variable for every export. When the attempt's environment also delivers the token
 * through the standard OTLP headers variable, that entry is replaced too, so a child process or
 * an exporter created from now on starts with the current token.
 */
export function installTelemetryToken(
  current: ExecutionIdentity | undefined,
  update: { runId: string; attemptNumber: number; token: string },
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (current?.run.id !== update.runId || current.attempt.number !== update.attemptNumber) {
    return false;
  }

  env[TELEMETRY_TOKEN_ENV_KEY] = update.token;

  const headers = env[OTLP_HEADERS_ENV_KEY];
  if (headers) {
    let replaced = false;
    const entries = headers.split(",").map((entry) => {
      if (otlpHeaderName(entry) !== INGEST_TOKEN_HEADER) return entry;
      replaced = true;
      return `${INGEST_TOKEN_HEADER}=Bearer%20${update.token}`;
    });
    if (replaced) env[OTLP_HEADERS_ENV_KEY] = entries.join(",");
  }

  return true;
}

/**
 * Returns the attempt's variables with its token in the telemetry token variable, whichever kind
 * of token the attempt was given. An attempt that got the environment's long-lived token has it
 * only in the standard OTLP headers variable (a deployed attempt) or in the resource attributes
 * variable (a development attempt), so it is copied from there, and the variable it came in is
 * left as it is. The task process then holds either kind in the one variable its exporters read
 * for every export, and a replacement of either kind is installed the same way.
 */
export function withTelemetryTokenVariable(
  executionEnv: Record<string, string>
): Record<string, string> {
  if (executionEnv[TELEMETRY_TOKEN_ENV_KEY]) return executionEnv;

  const entry = otlpHeaderEntries(executionEnv[OTLP_HEADERS_ENV_KEY]).find(
    (entry) => otlpHeaderName(entry) === INGEST_TOKEN_HEADER
  );
  const token =
    (entry ? otlpHeaderToken(entry) : undefined) ??
    resourceAttributeToken(executionEnv[RESOURCE_ATTRIBUTES_ENV_KEY]);

  return token ? { ...executionEnv, [TELEMETRY_TOKEN_ENV_KEY]: token } : executionEnv;
}

function resourceAttributeToken(serialized: string | undefined): string | undefined {
  if (!serialized) return undefined;
  try {
    const token: unknown = JSON.parse(serialized)?.[ENVIRONMENT_TOKEN_ATTRIBUTE];
    return typeof token === "string" && token ? token : undefined;
  } catch {
    // A value that isn't JSON carries no token.
    return undefined;
  }
}

/**
 * Returns the attempt's variables with the token taken out of the standard OTLP headers variable,
 * for a project that asked for that. The other entries of the variable are kept. The token stays
 * in its own variable, which only the Trigger.dev SDK's exporters read, and a refresh then has no
 * entry to replace. An attempt that got the environment's long-lived token has it only in the
 * headers variable, so it is moved to that same variable: the SDK's exporters keep sending it,
 * and other OpenTelemetry SDKs don't.
 */
export function withoutTelemetryTokenHeader(
  executionEnv: Record<string, string>
): Record<string, string> {
  const withVariable = withTelemetryTokenVariable(executionEnv);
  const headers = withVariable[OTLP_HEADERS_ENV_KEY];
  if (!headers) return withVariable;

  const kept = otlpHeaderEntries(headers).filter(
    (entry) => otlpHeaderName(entry) !== INGEST_TOKEN_HEADER
  );
  const { [OTLP_HEADERS_ENV_KEY]: _removed, ...rest } = withVariable;

  return { ...rest, ...(kept.length > 0 ? { [OTLP_HEADERS_ENV_KEY]: kept.join(",") } : {}) };
}

function otlpHeaderEntries(headers: string | undefined): string[] {
  return (headers ?? "").split(",").filter((entry) => entry.trim() !== "");
}

// The token in a token header entry: its value percent-decoded, without the `Bearer` scheme.
function otlpHeaderToken(entry: string): string | undefined {
  const separator = entry.indexOf("=");
  if (separator === -1) return undefined;
  let value: string;
  try {
    value = decodeURIComponent(entry.slice(separator + 1).trim());
  } catch {
    return undefined;
  }
  const token = value.startsWith("Bearer ") ? value.slice("Bearer ".length).trim() : value;
  return token || undefined;
}

/** As for the run token: a reused process must not keep another attempt's telemetry token. */
export function dropInheritedTelemetryToken(
  executionEnv: Record<string, string>,
  env: NodeJS.ProcessEnv = process.env
): void {
  if (!Object.hasOwn(executionEnv, TELEMETRY_TOKEN_ENV_KEY)) {
    delete env[TELEMETRY_TOKEN_ENV_KEY];
  }
}

function otlpHeaderName(entry: string): string {
  const separator = entry.indexOf("=");
  const raw = (separator === -1 ? entry : entry.slice(0, separator)).trim();

  try {
    return decodeURIComponent(raw).toLowerCase();
  } catch {
    return raw.toLowerCase();
  }
}
