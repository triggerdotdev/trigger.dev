const AUTHORIZATION_CODE_PATH_PREFIX = "/account/authorization-code/";
const REDACTED_AUTHORIZATION_CODE_PATH = "/account/authorization-code/[redacted]";
const ROUTER_PATH = Symbol.for("trigger.routerPath");

type RequestTarget = {
  originalUrl?: string;
  url?: string;
  hostname?: string;
  [ROUTER_PATH]?: string | null;
};

export function getRouterPath(request: RequestTarget): string | undefined {
  const cached = request[ROUTER_PATH];
  if (cached !== undefined) {
    return cached ?? undefined;
  }

  const target = request.originalUrl ?? request.url;
  if (!target) {
    request[ROUTER_PATH] = null;
    return undefined;
  }

  try {
    // Build the URL the way @remix-run/express does: the host concatenated in front of the
    // request target, not the target resolved against a base. Resolving treats `//x/api/...`
    // and absolute-form targets differently from Remix, and ignores a Host that moves the path.
    // Protocol and port can't change how the path parses, so they're left out.
    const host = request.hostname || "localhost";
    const pathname = normalizeLikeRouter(new URL(`http://${host}${target}`).pathname);
    request[ROUTER_PATH] = pathname;
    return pathname;
  } catch {
    request[ROUTER_PATH] = null;
    return undefined;
  }
}

/**
 * Remix decodes each path segment (keeping an encoded `/` as `%2F`) and matches routes
 * case-insensitively, so `/%61pi/v1/runs` and `/API/v1/runs` both reach `api.v1.runs`.
 * Middleware that only applies to some paths must match the same form, or an encoded or
 * uppercase path reaches the route without it. Lowercased because every path matcher in
 * the server is written in lowercase.
 */
function normalizeLikeRouter(pathname: string): string {
  let decoded: string;
  try {
    decoded = pathname
      .split("/")
      .map((segment) => decodeURIComponent(segment).replace(/\//g, "%2F"))
      .join("/");
  } catch {
    // Remix falls back to the raw path when a segment is malformed, and so do we.
    decoded = pathname;
  }
  return decoded.toLowerCase();
}

export function pathHasPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

const RUN_LOG_DOWNLOAD_PATH = /^\/api\/v1\/runs\/[^/]+\/logs\/download\/?$/;

/** Hides the token of a run log download link, a path or a full URL; other URLs are returned as is. */
export function redactRunLogDownloadToken(value: string): string {
  const queryIndex = value.indexOf("?");
  if (queryIndex === -1) return value;

  const base = value.slice(0, queryIndex);
  let pathname: string;
  try {
    pathname = new URL(base, "http://localhost").pathname;
  } catch {
    return value;
  }
  if (!RUN_LOG_DOWNLOAD_PATH.test(normalizeLikeRouter(pathname))) return value;

  const params = new URLSearchParams(value.slice(queryIndex + 1));
  if (!params.has("token")) return value;
  params.set("token", "[redacted]");
  return `${base}?${params.toString()}`;
}

/** Hides a download token in a Sentry event's request, whose query may sit in query_string. */
export function redactRunLogDownloadEventRequest(request?: {
  url?: string;
  query_string?: unknown;
}): void {
  if (!request?.url) return;
  const query = request.query_string;
  const target = typeof query === "string" && query ? `${request.url}?${query}` : request.url;
  if (redactRunLogDownloadToken(target) === target) return;
  request.url = redactRunLogDownloadToken(request.url);
  delete request.query_string;
}

/** Span attributes that replace the URL the HTTP instrumentation records for a download link. */
export function redactedIncomingUrlAttributes(request: {
  url?: string;
  headers: { host?: string };
}): Record<string, string> {
  const target = request.url ?? "";
  const redacted = redactRunLogDownloadToken(target);
  if (redacted === target) return {};
  return {
    "http.target": redacted,
    "http.url": `http://${request.headers.host ?? "localhost"}${redacted}`,
    "url.query": redacted.slice(redacted.indexOf("?") + 1),
  };
}

export function sanitizeHttpUrl(value: string): string {
  const queryIndex = value.indexOf("?");
  const path = queryIndex === -1 ? value : value.slice(0, queryIndex);

  return path.startsWith(AUTHORIZATION_CODE_PATH_PREFIX) ? REDACTED_AUTHORIZATION_CODE_PATH : path;
}
