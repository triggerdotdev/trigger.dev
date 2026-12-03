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
  { name: "internal", prefixes: ["/internal/buffer", "/metrics"] },
  { name: "admin-api", prefixes: ["/admin/api"] },
  { name: "admin-ui", prefixes: ["/admin", "/storybook"] },
  // Socket.IO transport for managed workers (/worker) and `trigger dev` (/dev-worker).
  { name: "sockets", prefixes: ["/socket.io"] },
  { name: "otel", prefixes: ["/otel"] },
  {
    name: "api",
    prefixes: ["/api", "/realtime", "/engine"],
    exact: ["/mcp", "/.well-known/oauth-protected-resource"],
    patterns: [/^\/projects\/v3\/[^/]+\/metrics$/, /^\/\.well-known\/oauth-protected-resource\//],
  },
  {
    name: "webhooks",
    prefixes: ["/webhooks", "/internal/webhooks", "/integrations", "/vercel"],
  },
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
    patterns: [/^\/[^/]+\/\.well-known\/(openid-configuration|jwks\.json)$/],
  },
  // Browser scripts, styles and static files, needed by any service that renders pages.
  { name: "assets", exact: ["/favicon.ico", "/build-version"], prefixes: ["/assets", "/emails"] },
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

/**
 * Decides one request: true to serve it. Requests outside the service's groups are logged;
 * `report` then serves them as before, `enforce` refuses them.
 */
function checkRouteGroups(
  config: RouteGroupsConfig,
  request: { method?: string; originalUrl?: string; url?: string; hostname?: string },
  log: (line: string) => void
): boolean {
  const pathname = getRouterPath(request);
  if (routeGroupsAllow(config, pathname)) return true;

  const enforced = config.mode === "enforce";
  log(
    JSON.stringify({
      message: "Request outside this service's route groups",
      method: request.method,
      path: sanitizeHttpUrl(request.originalUrl ?? request.url ?? ""),
      group: pathname ? (routeGroupFor(pathname) ?? null) : null,
      enforced,
    })
  );
  return !enforced;
}

const defaultLog = (line: string) => console.log(line);

/** The Express middleware for `ROUTE_GROUPS`. A refused request gets a 404. */
export function createRouteGroupsMiddleware(
  config: RouteGroupsConfig,
  log: (line: string) => void = defaultLog
): RequestHandler {
  return (req, res, next) => {
    if (checkRouteGroups(config, req, log)) {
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
  log: (line: string) => void = defaultLog
) {
  return (req: IncomingMessage, callback: (error: string | null, success: boolean) => void) => {
    // Engine.IO claims a request by its raw URL prefix, so `/socket.io/../x` reaches it. Only a
    // path that normalizes into the sockets group is a Socket.IO request.
    const pathname = getRouterPath(req);
    const allowed =
      pathname !== undefined &&
      routeGroupFor(pathname) === "sockets" &&
      checkRouteGroups(config, req, log);
    callback(allowed ? null : "Not Found", allowed);
  };
}
