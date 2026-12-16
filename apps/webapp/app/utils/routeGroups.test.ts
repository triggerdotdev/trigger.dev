import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { getRouterPath } from "./sanitizeHttpUrl";
import {
  createRouteGroupsMiddleware,
  createRouteGroupsNamespaceGate,
  createRouteGroupsSocketGate,
  parseRouteGroups,
  routeGroupFor,
  routeGroupsAllow,
  servesRouteGroup,
  type RouteGroup,
} from "./routeGroups";

const ROUTES_DIR = join(__dirname, "..", "routes");

type RouteFile = { id: string; path: string; source: string };

function routeFiles(): RouteFile[] {
  return readdirSync(ROUTES_DIR).flatMap((name) => {
    const fullPath = join(ROUTES_DIR, name);
    if (/\.test\.tsx?$/.test(name)) return [];
    if (statSync(fullPath).isDirectory()) {
      const route = ["route.tsx", "route.ts"].map((file) => join(fullPath, file)).find(existsSync);
      return route
        ? [{ id: name, path: samplePath(name), source: readFileSync(route, "utf8") }]
        : [];
    }
    if (!/\.tsx?$/.test(name)) return [];
    const id = name.replace(/\.tsx?$/, "");
    return [{ id, path: samplePath(id), source: readFileSync(fullPath, "utf8") }];
  });
}

/** A concrete URL path for a flat route id, with every param and splat filled in. */
function samplePath(id: string): string {
  const segments: string[] = [];
  let current = { raw: "", literal: "" };
  let escaped = false;
  for (const char of id) {
    if (char === "[") escaped = true;
    else if (char === "]") escaped = false;
    else if (char === "." && !escaped) {
      segments.push(segmentPath(current));
      current = { raw: "", literal: "" };
    } else {
      current.raw += escaped ? "#" : char;
      current.literal += char;
    }
  }
  segments.push(segmentPath(current));
  const path = segments.filter(Boolean).join("/");
  return getRouterPath({ originalUrl: `/${path}` })!;
}

/** Escaped characters (`[_]`) are literal; an unescaped leading `_` is a pathless layout. */
function segmentPath({ raw, literal }: { raw: string; literal: string }): string {
  if (raw === "_index" || raw.startsWith("_")) return "";
  if (raw.startsWith("$")) return "x";
  return raw.endsWith("_") ? literal.slice(0, -1) : literal;
}

const PRIVATE_GROUPS: RouteGroup[] = ["secret-proxy", "worker", "internal"];
const ADMIN_GROUPS: RouteGroup[] = ["admin-api", "admin-ui"];

describe("route groups", () => {
  const routes = routeFiles();

  it("puts every route in a group", () => {
    const missing = routes.filter((route) => !routeGroupFor(route.path)).map((route) => route.id);
    expect(missing).toEqual([]);
  });

  it("keeps routes in a group that matches their authentication", () => {
    const misplaced = routes.flatMap((route) => {
      const group = routeGroupFor(route.path)!;
      if (
        /create(Loader|Action)WorkerApiRoute|secretProxy\/resolveAction\.server/.test(
          route.source
        ) &&
        !PRIVATE_GROUPS.includes(group)
      ) {
        return [`${route.id}: cell credentials in ${group}`];
      }
      if (
        /requireAdminApiRequest|requireAdmin\b/.test(route.source) &&
        !ADMIN_GROUPS.includes(group)
      ) {
        return [`${route.id}: admin check in ${group}`];
      }
      if (
        /dashboardLoader|dashboardAction|requireUser(Id)?\(/.test(route.source) &&
        [...PRIVATE_GROUPS, "gateway", "api", "otel"].includes(group)
      ) {
        return [`${route.id}: dashboard session in ${group}`];
      }
      return [];
    });
    expect(misplaced).toEqual([]);
  });

  it("ignores a trailing slash, which the server redirects away", () => {
    expect(routeGroupFor("/healthcheck/")).toBe("health");
    expect(routeGroupFor("/projects/v3/proj_123/metrics/")).toBe("api");
    expect(routeGroupFor("/")).toBe("dashboard");
  });

  it("serves OIDC discovery apart from login, and integration setup with the dashboard", () => {
    expect(routeGroupFor("/acme/.well-known/openid-configuration")).toBe("oidc");
    expect(routeGroupFor("/acme/.well-known/jwks.json")).toBe("oidc");
    expect(routeGroupFor("/.well-known/oauth-authorization-server")).toBe("auth");
    expect(routeGroupFor("/vercel/install")).toBe("dashboard");
    expect(routeGroupFor("/integrations/slack/callback")).toBe("dashboard");
    expect(routeGroupFor("/webhooks/v1/ingest/abc")).toBe("webhooks");
  });

  it("allows metrics scrapes without opening buffer ingestion", () => {
    const config = parseRouteGroups("api,metrics", "enforce")!;
    expect(routeGroupsAllow(config, "/metrics")).toBe(true);
    expect(routeGroupsAllow(config, "/internal/buffer/items")).toBe(false);
    expect(routeGroupFor("/internal/buffer/items")).toBe("internal");
  });

  it("keeps browser assets out of the dashboard group", () => {
    const config = parseRouteGroups("admin-ui,auth,assets", undefined)!;
    expect(routeGroupsAllow(config, "/assets/entry.client-abc.js")).toBe(true);
    expect(routeGroupsAllow(config, "/admin/feature-flags")).toBe(true);
    expect(routeGroupsAllow(config, "/orgs/acme")).toBe(false);
  });

  it("serves the admin env favicons as assets", () => {
    expect(routeGroupFor("/favicon-admin-test.svg")).toBe("assets");
    expect(routeGroupFor("/favicon-admin-prod.svg")).toBe("assets");
  });

  it("matches encoded and uppercase paths like the router", () => {
    expect(
      routeGroupFor(getRouterPath({ originalUrl: "/ENGINE/v1/%73ecret-proxy/resolve" })!)
    ).toBe("secret-proxy");
  });
});

describe("parseRouteGroups", () => {
  it("serves everything when unset", () => {
    expect(parseRouteGroups(undefined, undefined)).toBeUndefined();
    expect(parseRouteGroups("", "enforce")).toBeUndefined();
    expect(parseRouteGroups("*", undefined)).toBeUndefined();
  });

  it("serves only the listed groups", () => {
    const config = parseRouteGroups("secret-proxy", undefined)!;
    expect(config.mode).toBe("enforce");
    expect(routeGroupsAllow(config, "/engine/v1/secret-proxy/resolve")).toBe(true);
    expect(routeGroupsAllow(config, "/healthcheck")).toBe(true);
    expect(routeGroupsAllow(config, "/engine/v1/worker-actions/dequeue")).toBe(false);
    expect(routeGroupsAllow(config, "/api/v1/runs")).toBe(false);
    expect(routeGroupsAllow(config, "/not-a-route")).toBe(false);
    expect(routeGroupsAllow(config, undefined)).toBe(false);
  });

  it("removes groups from everything", () => {
    const config = parseRouteGroups("*,-secret-proxy", "report")!;
    expect(config.mode).toBe("report");
    expect(routeGroupsAllow(config, "/engine/v1/secret-proxy/resolve")).toBe(false);
    expect(routeGroupsAllow(config, "/engine/v1/worker-actions/dequeue")).toBe(true);
    expect(routeGroupsAllow(config, "/orgs/acme")).toBe(true);
  });

  it("rejects unknown groups and modes", () => {
    expect(() => parseRouteGroups("secret-proxy,typo", undefined)).toThrow(/typo/);
    expect(() => parseRouteGroups("api", "warn")).toThrow(/ROUTE_GROUPS_MODE/);
  });
});

describe("servesRouteGroup", () => {
  it("is true unless an enforced config leaves the group out", () => {
    expect(servesRouteGroup(undefined, "secret-proxy")).toBe(true);
    expect(servesRouteGroup(parseRouteGroups("*,-secret-proxy", "report"), "secret-proxy")).toBe(
      true
    );
    expect(servesRouteGroup(parseRouteGroups("*,-secret-proxy", "enforce"), "secret-proxy")).toBe(
      false
    );
    expect(servesRouteGroup(parseRouteGroups("secret-proxy", "enforce"), "secret-proxy")).toBe(
      true
    );
  });
});

describe("createRouteGroupsSocketGate", () => {
  function decide(groups: string, mode: string, url: string) {
    const lines: string[] = [];
    const gate = createRouteGroupsSocketGate(parseRouteGroups(groups, mode)!, {
      log: (line) => lines.push(line),
    });
    let result: boolean | undefined;
    gate({ url } as never, (_error, success) => (result = success));
    return { result, lines };
  }

  it("refuses Socket.IO handshakes on a service without the sockets group", () => {
    const url = "/socket.io/?EIO=4&transport=websocket";
    expect(decide("secret-proxy", "enforce", url)).toMatchObject({ result: false });
    expect(decide("*,-secret-proxy", "enforce", url)).toMatchObject({ result: true, lines: [] });
  });

  it("refuses a handshake whose path only starts with /socket.io before normalization", () => {
    const url = "/socket.io/../engine/v1/secret-proxy/x?EIO=4&transport=polling";
    expect(decide("secret-proxy", "enforce", url)).toMatchObject({ result: false });
    expect(decide("secret-proxy", "report", url)).toMatchObject({ result: false });
  });

  it("only logs in report mode", () => {
    const { result, lines } = decide("secret-proxy", "report", "/socket.io/?EIO=4");
    expect(result).toBe(true);
    expect(lines).toHaveLength(1);
  });
});

describe("createRouteGroupsNamespaceGate", () => {
  function connect(groups: string, mode: string, group: RouteGroup) {
    const lines: string[] = [];
    const gate = createRouteGroupsNamespaceGate(parseRouteGroups(groups, mode)!, group, {
      log: (line) => lines.push(line),
    });
    let error: Error | undefined;
    gate({ nsp: { name: "/worker" } }, (err) => (error = err));
    return { refused: error !== undefined, lines };
  }

  it("refuses the managed worker namespace on a service that only serves the api", () => {
    expect(connect("api,sockets", "enforce", "worker")).toMatchObject({ refused: true });
    expect(connect("worker,sockets", "enforce", "worker")).toMatchObject({
      refused: false,
      lines: [],
    });
  });

  it("only logs in report mode", () => {
    const { refused, lines } = connect("api,sockets", "report", "worker");
    expect(refused).toBe(false);
    expect(lines).toHaveLength(1);
  });
});

describe("out-of-group log lines", () => {
  it("caps lines per group per minute and reports what it held back", () => {
    // Catches: a flood of refused requests writing one blocking log line each.
    const lines: string[] = [];
    let clock = 0;
    const middleware = createRouteGroupsMiddleware(parseRouteGroups("api", "enforce")!, {
      log: (line) => lines.push(line),
      linesPerMinute: 2,
      now: () => clock,
    });
    const send = (path: string) =>
      middleware(
        { method: "GET", originalUrl: path } as never,
        { status: () => ({ send: () => {} }) } as never,
        () => {}
      );

    for (let i = 0; i < 5; i++) send(`/orgs/org-${i}`);
    send("/login");
    expect(lines.map((line) => JSON.parse(line).group)).toEqual(["dashboard", "dashboard", "auth"]);

    clock = 60_000;
    send("/orgs/again");
    expect(JSON.parse(lines[3])).toMatchObject({ path: "/orgs/again", linesHeldBack: 3 });
  });
});
