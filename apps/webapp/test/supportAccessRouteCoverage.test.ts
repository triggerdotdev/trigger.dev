import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { supportAccessRuleFor } from "~/utils/impersonationState";

/**
 * Every route a Support Access session might reach is either under a rule in
 * `supportAccessPolicy` or listed here with why it stays refused. A new route that acts on one
 * org's data outside /orgs/<slug> fails this test until it gets a resolver or a reason.
 */
const REFUSED: Record<string, string> = {
  "[_].$": "Placeholder catch-all; no org data.",
  "$organizationSlug.[.well-known].jwks[.]json": "Public OIDC metadata; never reads the session.",
  "$organizationSlug.[.well-known].openid-configuration":
    "Public OIDC metadata; never reads the session.",
  "[.well-known].oauth-authorization-server": "Public OAuth metadata; never reads the session.",
  "_app._index":
    "/ redirects to the customer's last-used org; the policy sends it to the session's.",
  "_app.github.callback": "Installs the GitHub app on the customer's account.",
  "_app.github.install": "Installs the GitHub app on the customer's account.",
  "_app.timezones": "Not needed for support.",
  "auth.": "Signs in; the staff member's own login, never the customer's.",
  "login.": "Signs in; the staff member's own login, never the customer's.",
  magic: "Signs in; the staff member's own login, never the customer's.",
  "mfa.setup": "Changes MFA on the customer's account.",
  healthcheck: "No session.",
  metrics: "Prometheus endpoint; no session.",
  "integrations.$serviceName.callback": "Connects an integration as the customer.",
  "internal.": "Internal endpoints with their own auth; never reads the session.",
  "invite-": "Account-level: accepts or manages invites as the customer.",
  invites: "Account-level: invites for the customer's account.",
  "mcp.confirm.$confirmationId": "Grants an MCP client a token on the customer's account.",
  "oauth.": "Grants OAuth tokens on the customer's account.",
  "ph.$": "Analytics proxy; no session.",
  "projects.v3.$projectRef.metrics": "Authenticated by personal access token, not the session.",
  promo: "Redeems a promo code on the customer's account.",
  "realtime.": "Authenticated by API key or public token, not the session.",
  "api.": "Authenticated by API key, personal access token or JWT, not the session.",
  "ai.": "Authenticated by API key or run token, not the session.",
  "engine.": "Authenticated by worker token, not the session.",
  "otel.": "Authenticated by API key, not the session.",
  "webhooks.": "Authenticated by signature, not the session.",
  storybook: "Development-only component gallery.",
  "storybook.": "Development-only component gallery.",
  "unsubscribe.$userId.$token": "Changes the customer's email settings by token.",
  "vercel.": "Installs or configures the Vercel integration as the customer.",
  "resources.account.": "Account-level change; never allowed.",
  "resources.docs.me": "Docs sign-in as the customer's account.",
  "resources.docs.signin": "Docs sign-in as the customer's account.",
  "resources.feedback": "Opens a support thread as the customer, naming their org.",
  _app: "Layout; renders under its child routes' rules.",
  account: "Layout for /account pages, which are read-only.",
};

const ROUTES_DIR = join(__dirname, "../app/routes");

function routeIds(): string[] {
  return readdirSync(ROUTES_DIR)
    .filter((name) => !name.startsWith("."))
    .filter((name) => {
      const full = join(ROUTES_DIR, name);
      if (!statSync(full).isDirectory()) return /\.(tsx?|jsx?)$/.test(name);
      return readdirSync(full).some((f) => /^route\.(tsx?|jsx?)$/.test(f));
    })
    .map((name) => name.replace(/\.(tsx?|jsx?)$/, ""));
}

// Remix flat routes: dots are slashes, `[x]` escapes, `_x` is a pathless layout, `x_` opts out of
// its parent's layout, `$x` is a param and `$` a splat. Params get a sample value.
function samplePath(id: string): string {
  const segments: string[] = [];
  for (const raw of id.split(/\.(?![^[]*\])/)) {
    if (raw === "_index" || (raw.startsWith("_") && !raw.startsWith("_["))) continue;
    let segment = raw.replace(/_$/, "").replace(/\[([^\]]*)\]/g, "$1");
    if (segment === "$") segment = "sample";
    else if (segment.startsWith("$")) segment = `sample-${segment.slice(1)}`;
    segments.push(segment);
  }
  return `/${segments.join("/")}`;
}

function refusedReason(id: string): string | undefined {
  if (REFUSED[id]) return REFUSED[id];
  const prefix = Object.keys(REFUSED).find(
    (key) => (key.endsWith(".") || key.endsWith("-")) && id.startsWith(key)
  );
  return prefix ? REFUSED[prefix] : undefined;
}

describe("Support Access route coverage", () => {
  it("puts every route under a rule or a reason", () => {
    const uncovered = routeIds().filter(
      (id) => supportAccessRuleFor(samplePath(id)) === undefined && !refusedReason(id)
    );
    expect(uncovered).toEqual([]);
  });

  // Catches: an org-path route that takes a run but trusts the route to check its org.
  it("resolves the run on every org-path route that takes one", () => {
    const orgRoute = (id: string) => /^(?:_app\.|resources\.)?orgs\.\$organizationSlug\./.test(id);
    const ids = routeIds().filter(orgRoute);
    const withRun = ids.filter((id) => id.includes(".runs.$runParam"));
    expect(withRun.length).toBeGreaterThan(0);
    expect(withRun.filter((id) => supportAccessRuleFor(samplePath(id)) !== "org_run")).toEqual([]);
    // Static routes beside `runs/$runParam` aren't read as a run id, or they'd always be refused.
    const staticRuns = ids.filter((id) => /\.runs\.[^$_]/.test(id) && !id.includes(".runs.$"));
    expect(staticRuns.length).toBeGreaterThan(0);
    expect(staticRuns.filter((id) => supportAccessRuleFor(samplePath(id)) === "org_run")).toEqual(
      []
    );
  });

  // Catches: an org-path route that takes a project but trusts the route to check its org.
  it("resolves the project on every org-path route that takes one", () => {
    const ids = routeIds().filter((id) =>
      /^(?:_app\.|resources\.)?orgs\.\$organizationSlug\.projects\.\$projectParam/.test(id)
    );
    expect(ids.length).toBeGreaterThan(0);
    const resolved = new Set(["org_project", "org_run"]);
    expect(ids.filter((id) => !resolved.has(supportAccessRuleFor(samplePath(id)) ?? ""))).toEqual(
      []
    );
  });

  it("lists no refused route that no longer exists", () => {
    const ids = routeIds();
    const stale = Object.keys(REFUSED).filter(
      (key) => !ids.some((id) => id === key || id.startsWith(key))
    );
    expect(stale).toEqual([]);
  });

  it("reads route files as the router does", () => {
    expect(samplePath("_app.orgs.$organizationSlug.projects.$projectParam")).toBe(
      "/orgs/sample-organizationSlug/projects/sample-projectParam"
    );
    expect(samplePath("account_.authorization-code.$authorizationCode")).toBe(
      "/account/authorization-code/sample-authorizationCode"
    );
    expect(samplePath("resources.packets.$environmentId.$")).toBe(
      "/resources/packets/sample-environmentId/sample"
    );
    expect(samplePath("$organizationSlug.[.well-known].jwks[.]json")).toBe(
      "/sample-organizationSlug/.well-known/jwks.json"
    );
  });
});
