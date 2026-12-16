import type { RequestHandler } from "express";
import type { IncomingMessage } from "node:http";
import { getRouterPath, pathHasPrefix, sanitizeHttpUrl } from "./sanitizeHttpUrl";

/**
 * Every webapp path belongs to one route group. A service set with `ROUTE_GROUPS` serves only
 * its groups; unset, it serves everything. Groups are checked in order, so a narrow group must
 * come before a broader one that shares its prefix.
 */
const ROUTE_GROUP_DEFINITIONS = [
  // Every service answers load balancer health checks, whatever its groups.
  { name: "health", exact: ["/healthcheck"] },
  { name: "secret-proxy", prefixes: ["/engine/v1/secret-proxy"] },
  { name: "worker", prefixes: ["/engine/v1/worker-actions"] },
  { name: "internal", prefixes: ["/internal/buffer"] },
  { name: "metrics", exact: ["/metrics"] },
  { name: "admin-api", prefixes: ["/admin/api"] },
  { name: "admin-ui", prefixes: ["/admin", "/storybook"] },
  // Socket.IO transport for managed workers (/worker) and `trigger dev` (/dev-worker).
  { name: "sockets", prefixes: ["/socket.io"] },
  { name: "otel", prefixes: ["/otel"] },
  { name: "gateway", prefixes: ["/ai"] },
  {
    name: "api",
    prefixes: ["/api", "/realtime", "/engine"],
    exact: ["/mcp", "/.well-known/oauth-protected-resource"],
    patterns: [/^\/projects\/v3\/[^/]+\/metrics$/, /^\/\.well-known\/oauth-protected-resource\//],
  },
  { name: "webhooks", prefixes: ["/webhooks", "/internal/webhooks"] },
  // Per-org OIDC discovery and signing keys, fetched by outside token verifiers.
  { name: "oidc", patterns: [/^\/[^/]+\/\.well-known\/(openid-configuration|jwks\.json)$/] },
  {
    name: "auth",
    prefixes: [
      "/login",
      "/logout",
      "/magic",
      "/mfa",
      "/auth",
      "/oauth",
      "/.well-known",
      "/invites",
      "/invite-accept",
      "/invite-resend",
      "/invite-revoke",
      "/unsubscribe",
    ],
  },
  // Browser scripts, styles and static files, needed by any service that renders pages.
  {
    name: "assets",
    exact: ["/favicon.ico", "/favicon-admin-test.svg", "/favicon-admin-prod.svg", "/build-version"],
    prefixes: ["/assets", "/emails"],
  },
  {
    name: "dashboard",
    exact: ["/"],
    prefixes: [
      "/orgs",
      "/resources",
      "/projects",
      "/account",
      "/@",
      "/runs",
      "/deployments",
      "/github",
      "/vercel",
      "/integrations",
      "/timezones",
      "/promo",
      "/ph",
      "/confirm-basic-details",
      "/mcp/confirm",
      "/_",
    ],
  },
] as const satisfies ReadonlyArray<{
  name: string;
  prefixes?: readonly string[];
  exact?: readonly string[];
  patterns?: readonly RegExp[];
}>;

export type RouteGroup = (typeof ROUTE_GROUP_DEFINITIONS)[number]["name"];
const ROUTE_GROUPS: readonly RouteGroup[] = ROUTE_GROUP_DEFINITIONS.map(({ name }) => name);

/**
 * The group a router-normalized path belongs to, or undefined for an unknown path. A trailing
 * slash is ignored, as the server redirects it to the path without one.
 */
export function routeGroupFor(rawPathname: string): RouteGroup | undefined {
  const pathname = rawPathname.length > 1 ? rawPathname.replace(/\/+$/, "") || "/" : rawPathname;
  for (const group of ROUTE_GROUP_DEFINITIONS) {
    if ("exact" in group && (group.exact as readonly string[]).includes(pathname)) {
      return group.name;
    }
    if ("prefixes" in group && group.prefixes.some((prefix) => pathHasPrefix(pathname, prefix))) {
      return group.name;
    }
    if ("patterns" in group && group.patterns.some((pattern) => pattern.test(pathname))) {
      return group.name;
    }
  }
}

type RouteGroupsMode = "report" | "enforce";

export type RouteGroupsConfig = {
  groups: ReadonlySet<RouteGroup>;
  mode: RouteGroupsMode;
};

/**
 * Parses `ROUTE_GROUPS`: a comma-separated list of groups, where `*` means every group and
 * `-name` removes one (`*,-secret-proxy`). Unset, empty or `*` alone means no restriction.
 * `ROUTE_GROUPS_MODE` defaults to `enforce`. Throws on an unknown group or mode.
 */
export function parseRouteGroups(
  value: string | undefined,
  modeValue: string | undefined
): RouteGroupsConfig | undefined {
  const entries = (value ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  if (entries.length === 0 || (entries.length === 1 && entries[0] === "*")) return undefined;

  const groups = new Set<RouteGroup>(["health"]);
  for (const entry of entries) {
    if (entry === "*") {
      ROUTE_GROUPS.forEach((group) => groups.add(group));
      continue;
    }
    const removed = entry.startsWith("-");
    const name = removed ? entry.slice(1) : entry;
    if (!isRouteGroup(name)) throw new Error(`Unknown route group in ROUTE_GROUPS: ${name}`);
    if (removed && name !== "health") groups.delete(name);
    else groups.add(name);
  }

  const mode = modeValue?.trim() || "enforce";
  if (mode !== "report" && mode !== "enforce") {
    throw new Error(`Invalid ROUTE_GROUPS_MODE: ${mode}`);
  }
  return { groups, mode };
}

function isRouteGroup(value: string): value is RouteGroup {
  return (ROUTE_GROUPS as readonly string[]).includes(value);
}

/** True when a service with this config can receive requests for `group`. */
export function servesRouteGroup(config: RouteGroupsConfig | undefined, group: RouteGroup) {
  return !config || config.mode === "report" || config.groups.has(group);
}

export function routeGroupsAllow(config: RouteGroupsConfig, pathname: string | undefined) {
  if (!pathname) return false;
  const group = routeGroupFor(pathname);
  return group !== undefined && config.groups.has(group);
}

const LOG_LINES_PER_MINUTE = 60;
const MINUTE_MS = 60_000;

export type RouteGroupsLogOptions = {
  log?: (line: string) => void;
  linesPerMinute?: number;
  now?: () => number;
};

type OutOfGroupRequest = {
  method?: string;
  path: string;
  group: RouteGroup | null;
  enforced: boolean;
};

/**
 * Logs requests outside the service's groups, at most `linesPerMinute` lines per group per minute,
 * so a flood of refused requests can't become a flood of blocking stdout writes. The next line
 * that gets through carries `linesHeldBack`, the number skipped since the previous one.
 */
function createOutOfGroupLogger({
  log = (line) => console.log(line),
  linesPerMinute = LOG_LINES_PER_MINUTE,
  now = Date.now,
}: RouteGroupsLogOptions) {
  const windows = new Map<string, { start: number; logged: number; heldBack: number }>();
  return (request: OutOfGroupRequest) => {
    const key = request.group ?? "unknown";
    const at = now();
    let window = windows.get(key);
    if (!window || at - window.start >= MINUTE_MS) {
      window = { start: at, logged: 0, heldBack: window?.heldBack ?? 0 };
      windows.set(key, window);
    }
    if (window.logged >= linesPerMinute) {
      window.heldBack += 1;
      return;
    }
    window.logged += 1;
    const linesHeldBack = window.heldBack;
    window.heldBack = 0;
    log(
      JSON.stringify({
        message: "Request outside this service's route groups",
        ...request,
        ...(linesHeldBack > 0 ? { linesHeldBack } : {}),
      })
    );
  };
}

type OutOfGroupLogger = ReturnType<typeof createOutOfGroupLogger>;

/**
 * Decides one request: true to serve it. Requests outside the service's groups are logged;
 * `report` then serves them as before, `enforce` refuses them.
 */
function checkRouteGroups(
  config: RouteGroupsConfig,
  request: { method?: string; originalUrl?: string; url?: string; hostname?: string },
  logOutOfGroup: OutOfGroupLogger
): boolean {
  const pathname = getRouterPath(request);
  if (routeGroupsAllow(config, pathname)) return true;

  const enforced = config.mode === "enforce";
  logOutOfGroup({
    method: request.method,
    path: sanitizeHttpUrl(request.originalUrl ?? request.url ?? ""),
    group: pathname ? (routeGroupFor(pathname) ?? null) : null,
    enforced,
  });
  return !enforced;
}

/** The Express middleware for `ROUTE_GROUPS`. A refused request gets a 404. */
export function createRouteGroupsMiddleware(
  config: RouteGroupsConfig,
  logOptions: RouteGroupsLogOptions = {}
): RequestHandler {
  const logOutOfGroup = createOutOfGroupLogger(logOptions);
  return (req, res, next) => {
    if (checkRouteGroups(config, req, logOutOfGroup)) {
      next();
      return;
    }
    res.status(404).send("Not Found");
  };
}

/**
 * The same check for Socket.IO, which is attached to the HTTP server and never passes through
 * Express. Used as Engine.IO's `allowRequest`, so it covers polling and WebSocket handshakes.
 */
export function createRouteGroupsSocketGate(
  config: RouteGroupsConfig,
  logOptions: RouteGroupsLogOptions = {}
) {
  const logOutOfGroup = createOutOfGroupLogger(logOptions);
  return (req: IncomingMessage, callback: (error: string | null, success: boolean) => void) => {
    // Engine.IO claims a request by its raw URL prefix, so `/socket.io/../x` reaches it. Only a
    // path that normalizes into the sockets group is a Socket.IO request.
    const pathname = getRouterPath(req);
    const allowed =
      pathname !== undefined &&
      routeGroupFor(pathname) === "sockets" &&
      checkRouteGroups(config, req, logOutOfGroup);
    callback(allowed ? null : "Not Found", allowed);
  };
}

/**
 * Socket.IO namespaces share the `/socket.io` path, so the gate above can't tell them apart. This
 * namespace middleware applies the group of the HTTP routes the namespace's clients use.
 */
export function createRouteGroupsNamespaceGate(
  config: RouteGroupsConfig,
  group: RouteGroup,
  logOptions: RouteGroupsLogOptions = {}
) {
  const logOutOfGroup = createOutOfGroupLogger(logOptions);
  return (socket: { nsp: { name: string } }, next: (error?: Error) => void) => {
    if (config.groups.has(group)) {
      next();
      return;
    }
    const enforced = config.mode === "enforce";
    logOutOfGroup({ path: `socket.io namespace ${socket.nsp.name}`, group, enforced });
    next(enforced ? new Error("Not Found") : undefined);
  };
}
