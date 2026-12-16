import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { parseAst, transformWithEsbuild } from "vite";
import { describe, expect, it, vi } from "vitest";
import { STAFF_CAPABILITIES, type StaffCapability } from "@trigger.dev/plugins";
import { ADMIN_TABS } from "~/components/admin/adminTabs";
import {
  type AdminApiAccess,
  decideAdminApiAccess,
  decideStaffAccess,
  type StaffAccessLevel,
} from "~/services/staffAccessDecision";

// Every admin page and admin API route says which staff capability opens it, or why none may, so a
// new admin route can't ship admin-only by accident or open to a grant nobody meant.

const routesDir = path.join(__dirname, "../app/routes");

const ROUTE_ACCESS = new Set<string>([...STAFF_CAPABILITIES, "LISTS", "STAFF"]);
const ADMIN_API_CALLS = new Set(["requireAdminApiRequest", "authenticateAdminRequest"]);

/** One `requireSuper` gate or admin API call, and what it declares. */
export type Declaration = {
  route: string;
  kind: "page" | "adminApi";
  /** Capabilities (and "LISTS"/"STAFF") that open it; empty when admin-only or undeclared. */
  access: string[];
  adminOnly: string | null;
  /** Admin API org routes: whether the org is named. */
  organizationId: boolean;
};

type Node = Record<string, any>;

function routeFiles(dir = routesDir): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return routeFiles(full);
    return /\.tsx?$/.test(name) ? [full] : [];
  });
}

function property(object: Node, key: string): Node | undefined {
  return object.properties?.find(
    (p: Node) => p.type === "Property" && (p.key?.name === key || p.key?.value === key)
  );
}

function strings(node: Node | undefined): string[] {
  if (!node) return [];
  if (node.type === "Literal" && typeof node.value === "string") return [node.value];
  if (node.type === "ArrayExpression") return node.elements.flatMap((e: Node) => strings(e));
  return [`<not a string literal: ${node.type}>`];
}

/** Every declaration in one route file's source. */
export async function declarationsIn(route: string, source: string): Promise<Declaration[]> {
  const { code } = await transformWithEsbuild(source, route.endsWith(".tsx") ? "m.tsx" : "m.ts");
  const found: Declaration[] = [];
  const visit = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    const n = node as Node;
    if (n.type === "ObjectExpression") {
      const gate = property(n, "requireSuper");
      if (gate?.value?.type === "Literal" && gate.value.value === true) {
        const adminOnly = property(n, "adminOnly");
        found.push({
          route,
          kind: "page",
          access: strings(property(n, "orStaff")?.value),
          adminOnly: adminOnly ? (strings(adminOnly.value)[0] ?? "") : null,
          organizationId: false,
        });
      }
    }
    if (n.type === "CallExpression" && ADMIN_API_CALLS.has(n.callee?.name)) {
      const access = n.arguments?.[1] as Node | undefined;
      const adminOnly = access?.type === "ObjectExpression" && property(access, "adminOnly");
      found.push({
        route,
        kind: "adminApi",
        access:
          access?.type === "ObjectExpression" ? strings(property(access, "capability")?.value) : [],
        adminOnly: adminOnly ? (strings(adminOnly.value)[0] ?? "") : null,
        organizationId:
          access?.type === "ObjectExpression" && property(access, "organizationId") !== undefined,
      });
    }
    for (const value of Object.values(n)) {
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === "object") visit(value);
    }
  };
  visit(parseAst(code));
  return found;
}

/** Why a declaration doesn't count, or null when it does. */
export function declarationProblem(d: Declaration): string | null {
  if (d.adminOnly !== null) {
    if (d.access.length > 0) return "declares both access and adminOnly";
    return d.adminOnly.trim().length >= 10 ? null : "adminOnly needs a reason";
  }
  if (d.access.length === 0) return "declares no capability and no adminOnly reason";
  const unknown = d.access.filter((a) => !ROUTE_ACCESS.has(a));
  if (unknown.length) return `unknown access ${unknown.join(", ")}`;
  if (d.kind === "adminApi") {
    if (d.access.length !== 1) return "an admin API route declares exactly one capability";
    const isOrg = !d.access[0]!.startsWith("PLATFORM_");
    if (isOrg !== d.organizationId) return "org capabilities, and only they, name the org";
  }
  return null;
}

async function allDeclarations(): Promise<Declaration[]> {
  const all = await Promise.all(
    routeFiles().map((file) =>
      declarationsIn(path.relative(routesDir, file), readFileSync(file, "utf8"))
    )
  );
  return all.flat();
}

/** The routes a grant of one capability opens: any declaration on the route lets it in. */
function routesOpenedBy(declarations: Declaration[], capability: string): string[] {
  return [
    ...new Set(declarations.filter((d) => d.access.includes(capability)).map((d) => d.route)),
  ].sort();
}

describe("admin route capabilities", () => {
  it("every requireSuper route and admin API route declares a capability or why it has none", async () => {
    const declarations = await allDeclarations();
    expect(declarations.filter((d) => d.kind === "page").length).toBeGreaterThan(20);
    expect(declarations.filter((d) => d.kind === "adminApi").length).toBeGreaterThan(30);
    const problems = declarations.flatMap((d) => {
      const problem = declarationProblem(d);
      return problem ? [`${d.route} (${d.kind}): ${problem}`] : [];
    });
    expect(problems).toEqual([]);
  });

  it("catches a route with its capability removed", async () => {
    const source = readFileSync(path.join(routesDir, "admin.queue-metrics.tsx"), "utf8");
    const stripped = source.replaceAll(', orStaff: "PLATFORM_OPS"', "");
    expect(stripped).not.toBe(source);
    const [first] = await declarationsIn("admin.queue-metrics.tsx", stripped);
    expect(declarationProblem(first!)).toBe("declares no capability and no adminOnly reason");

    const api = readFileSync(path.join(routesDir, "admin.api.v1.queue-metrics.ts"), "utf8");
    const bare = api.replaceAll(', { capability: "PLATFORM_OPS" }', "");
    expect(bare).not.toBe(api);
    const [call] = await declarationsIn("admin.api.v1.queue-metrics.ts", bare);
    expect(declarationProblem(call!)).toBe("declares no capability and no adminOnly reason");
  });

  // Each platform job opens its own pages and none of another job's.
  it("each platform capability opens only its own pages", async () => {
    const pages = (await allDeclarations()).filter((d) => d.kind === "page");
    expect(routesOpenedBy(pages, "PLATFORM_DIRECTORY")).toEqual([
      "admin.back-office._index.tsx",
      "admin.back-office.tsx",
    ]);
    expect(routesOpenedBy(pages, "PLATFORM_CONFIG")).toEqual([
      "admin.back-office._index.tsx",
      "admin.back-office.plugins.$page.tsx",
      "admin.back-office.tsx",
      "admin.feature-flags.tsx",
      "admin.llm-models.$modelId.tsx",
      "admin.llm-models._index.tsx",
      "admin.llm-models.missing.$model.tsx",
      "admin.llm-models.missing._index.tsx",
      "admin.llm-models.new.tsx",
      "admin.notifications.tsx",
    ]);
    expect(routesOpenedBy(pages, "PLATFORM_OPS")).toEqual([
      "admin.data-stores.tsx",
      "admin.queue-metrics.tsx",
    ]);
    expect(routesOpenedBy(pages, "PLATFORM_SECURITY")).toEqual([
      "admin.back-office.orgs.$orgId.tsx",
      "admin.back-office.tsx",
      "admin.oidc.tsx",
    ]);
  });

  it("each platform capability reaches only its own admin API routes", async () => {
    const api = (await allDeclarations()).filter((d) => d.kind === "adminApi");
    const opened = (capability: string) =>
      routesOpenedBy(api, capability).map((r) => r.replace(/^admin\.api\.v1\./, ""));
    expect(opened("PLATFORM_DIRECTORY")).toEqual([]);
    expect(opened("PLATFORM_SECURITY")).toEqual(["revoked-api-keys.$revokedApiKeyId.ts"]);
    expect(opened("PLATFORM_CONFIG")).toEqual([
      "feature-flag-rules.ts",
      "feature-flags.ts",
      "llm-models.$modelId.ts",
      "llm-models.missing.ts",
      "llm-models.reload.ts",
      "llm-models.seed.ts",
      "llm-models.ts",
      "platform-notifications.ts",
    ]);
    for (const route of opened("PLATFORM_OPS")) {
      expect(route).toMatch(
        /^(workers|queue-metrics|runs-replication|environments|migrate-legacy-master-queues|vercel-external-ids\.backfill|webhooks\.partitions\.bootstrap|deployments\.template-builds)\b/
      );
    }
    expect(
      routesOpenedBy(api, "BACK_OFFICE_EDIT").map((r) => r.replace(/^admin\.api\.v1\./, ""))
    ).toEqual([
      "orgs.$organizationId.feature-flags.ts",
      "orgs.$organizationId.session-duration.ts",
      "projects.$projectId.allowed-regions.ts",
    ]);
  });

  // A tab shows to whoever its page lets in, so nobody sees a tab that refuses them.
  it("each admin tab shows to the access its page declares", async () => {
    const pages = (await allDeclarations()).filter((d) => d.kind === "page");
    for (const tab of ADMIN_TABS) {
      const base = tab.path === "/admin" ? "admin" : tab.path.slice(1).replaceAll("/", ".");
      const route = [`${base}._index.tsx`, `${base}.tsx`].find((r) =>
        pages.some((d) => d.route === r)
      );
      const declared = [
        ...new Set(pages.filter((d) => d.route === route).flatMap((d) => d.access)),
      ].sort();
      // The access page has its own gate (`requireStaffAccessPage`), not `requireSuper`.
      const expected = tab.access[0] === "STAFF" ? [] : [...tab.access].sort();
      expect(declared, tab.label).toEqual(expected);
    }
  });

  // Granting grants and User.admin is outside every capability.
  it("keeps grant management and impersonating any user away from every grant", async () => {
    const declarations = await allDeclarations();
    const open = (route: string) =>
      declarations.filter((d) => d.route === route && d.access.length > 0);
    expect(open("admin._index.tsx").map((d) => d.access)).toEqual([["LISTS"]]);
    expect(declarations.filter((d) => d.route === "admin._index.tsx" && d.adminOnly)).toHaveLength(
      1
    );
    expect(open("admin.access.tsx")).toEqual([]);
    expect(open("admin.impersonate.tsx")).toEqual([]);
  });
});

/** The access a route declared, as the route passes it to `requireAdminApiRequest`. */
function accessOf(d: Declaration, organizationId: string | undefined): AdminApiAccess {
  if (d.adminOnly !== null) return { adminOnly: d.adminOnly };
  const capability = d.access[0] as StaffCapability;
  return d.organizationId
    ? ({ capability, organizationId } as AdminApiAccess)
    : ({ capability } as AdminApiAccess);
}

// On every admin API route, only a token bound to a live grant holding the route's
// capability (in the route's org) passes for a non-admin. The plugin answers whether a token is
// bound (its integration tests cover CLI login, MCP, no-expiry and foreign tokens); here a fake
// plugin knows one bound token, and every other kind is refused on every route.
describe("admin API tokens", () => {
  const staff = { id: "staff", admin: false };
  const admin = { id: "admin", admin: true };
  const GRANT: StaffAccessLevel = {
    level: "grant",
    grantId: "grant_1",
    expiresAt: new Date("2030-01-01T00:00:00Z"),
  };

  /** A plugin where `bound_pat` is bound to a grant holding `held` (in org_a for org capabilities). */
  function pluginHolding(held: string) {
    return vi.fn(
      async (
        owner: { id: string },
        tokenId: string,
        organizationId: string | null,
        capability: StaffCapability
      ): Promise<StaffAccessLevel> =>
        owner.id === "staff" &&
        tokenId === "bound_pat" &&
        capability === held &&
        (held.startsWith("PLATFORM_") ? organizationId === null : organizationId === "org_a")
          ? GRANT
          : { level: "none" }
    );
  }

  async function apiDeclarations() {
    const api = (await allDeclarations()).filter((d) => d.kind === "adminApi");
    expect(api.length).toBeGreaterThan(30);
    return api;
  }

  it("refuses every token kind but a bound one, on every route", async () => {
    for (const d of await apiDeclarations()) {
      const label = `${d.route}`;
      const held = d.access[0] ?? "none";
      const tokenAccess = pluginHolding(held);
      const decide = (tokenId: string | undefined, org = "org_a", user = staff) =>
        decideAdminApiAccess({ user, tokenId, access: accessOf(d, org), tokenAccess });

      // Unbound PATs, CLI login tokens and MCP tokens are PATs the plugin refuses.
      for (const token of ["unbound_pat", "cli_login", "mcp_client"]) {
        expect(await decide(token), `${label} ${token}`).toEqual({ level: "none" });
      }
      // A user-actor token has no PAT row id: refused without asking the plugin.
      const asked = tokenAccess.mock.calls.length;
      expect(await decide(undefined), `${label} user-actor`).toEqual({
        level: "none",
        reason: "no_token_id",
      });
      expect(tokenAccess.mock.calls.length).toBe(asked);
      // Someone else's token: the plugin is asked about its real owner, never the grantee.
      expect(await decide("bound_pat", "org_a", { id: "other", admin: false })).toEqual({
        level: "none",
      });

      if (d.adminOnly !== null) {
        expect(await decide("bound_pat"), `${label} adminOnly`).toEqual({
          level: "none",
          reason: "admin_only_route",
        });
      } else {
        expect(await decide("bound_pat"), `${label} bound`).toEqual(GRANT);
        if (d.organizationId) {
          expect(await decide("bound_pat", "org_b"), `${label} other org`).toEqual({
            level: "none",
          });
          expect(await decide("bound_pat", ""), `${label} no org`).toEqual({
            level: "none",
            reason: "org_unresolved",
          });
        }
      }
      // An admin passes every route without the plugin.
      const before = tokenAccess.mock.calls.length;
      expect(await decide(undefined, "org_a", admin), `${label} admin`).toEqual({
        level: "platform",
      });
      expect(tokenAccess.mock.calls.length).toBe(before);
    }
  });

  it("a bound token's grant opens only routes with its own capability", async () => {
    const api = await apiDeclarations();
    const tokenAccess = pluginHolding("PLATFORM_OPS");
    const opened: string[] = [];
    for (const d of api) {
      const result = await decideAdminApiAccess({
        user: staff,
        tokenId: "bound_pat",
        access: accessOf(d, "org_a"),
        tokenAccess,
      });
      if (result.level !== "none") opened.push(d.route);
    }
    expect(opened).toContain("admin.api.v1.queue-metrics.ts");
    expect(opened).not.toContain("admin.api.v1.feature-flags.ts");
    expect(
      api.filter((d) => opened.includes(d.route)).every((d) => d.access[0] === "PLATFORM_OPS")
    ).toBe(true);
  });

  it("resolves a route's org only for non-admins, and refuses when none resolves", async () => {
    const resolve = vi.fn(async () => undefined);
    const tokenAccess = pluginHolding("BACK_OFFICE_EDIT");
    const access: AdminApiAccess = { capability: "BACK_OFFICE_EDIT", organizationId: resolve };
    expect(
      await decideAdminApiAccess({ user: admin, tokenId: "bound_pat", access, tokenAccess })
    ).toEqual({ level: "platform" });
    expect(resolve).not.toHaveBeenCalled();
    expect(
      await decideAdminApiAccess({ user: staff, tokenId: "bound_pat", access, tokenAccess })
    ).toEqual({ level: "none", reason: "org_unresolved" });
    expect(tokenAccess).not.toHaveBeenCalled();
  });

  // A plugin that throws, rejects or hangs refuses grant holders and never touches admins.
  it("a broken plugin refuses tokens but still lets an admin through", async () => {
    const throwing = {
      checkToken: vi.fn(async () => {
        throw new Error("boom");
      }),
    };
    const hanging = { checkToken: vi.fn(() => new Promise<never>(() => {})) };
    for (const [controller, reason] of [
      [throwing, "plugin_error"],
      [hanging, "plugin_timeout"],
    ] as const) {
      const tokenAccess = (
        owner: { id: string; admin: boolean },
        tokenId: string,
        organizationId: string | null,
        capability: StaffCapability
      ) =>
        decideStaffAccess({
          realUser: owner,
          tokenId,
          organizationId,
          capability,
          controller: async () => controller as never,
          logError: vi.fn(),
          timeoutMs: 20,
        });
      const access: AdminApiAccess = { capability: "PLATFORM_OPS" };
      expect(
        await decideAdminApiAccess({ user: staff, tokenId: "bound_pat", access, tokenAccess })
      ).toEqual({ level: "none", reason });
      expect(
        await decideAdminApiAccess({ user: admin, tokenId: "bound_pat", access, tokenAccess })
      ).toEqual({ level: "platform" });
    }
    expect(throwing.checkToken).toHaveBeenCalledWith({
      userId: "staff",
      organizationId: null,
      capability: "PLATFORM_OPS",
      tokenId: "bound_pat",
    });
  });
});
