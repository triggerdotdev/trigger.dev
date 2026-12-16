import { describe, expect, it } from "vitest";
import {
  isSupportAccessExpired,
  resolveImpersonationState,
  supportAccessPolicy,
  decideResolved,
  fieldRefs,
} from "./impersonationState";

const IMPERSONATED = "user_1";
const ADMIN = "admin_1";

describe("resolveImpersonationState", () => {
  it("reports impersonation when the cookie's id is the resolved user", () => {
    expect(
      resolveImpersonationState({
        impersonatedUserId: IMPERSONATED,
        viewingAsUser: undefined,
        resolvedUserId: IMPERSONATED,
      })
    ).toEqual({ isImpersonating: true, isViewingAsUser: false });
  });

  it("carries the view-as-user flag inside an impersonation session", () => {
    expect(
      resolveImpersonationState({
        impersonatedUserId: IMPERSONATED,
        viewingAsUser: true,
        resolvedUserId: IMPERSONATED,
      })
    ).toEqual({ isImpersonating: true, isViewingAsUser: true });
  });

  // The case the strict comparison exists for: the session falls back to the
  // real admin's id when their admin role is revoked mid-session, while the
  // cookie still names the impersonation target. Both flags must read false so
  // the server-side values and the value published to the client agree.
  it("reports neither flag when the impersonated id is not the resolved user", () => {
    expect(
      resolveImpersonationState({
        impersonatedUserId: IMPERSONATED,
        viewingAsUser: true,
        resolvedUserId: ADMIN,
      })
    ).toEqual({ isImpersonating: false, isViewingAsUser: false });
  });

  it("reports neither flag when there is no impersonated id", () => {
    expect(
      resolveImpersonationState({
        impersonatedUserId: undefined,
        viewingAsUser: true,
        resolvedUserId: IMPERSONATED,
      })
    ).toEqual({ isImpersonating: false, isViewingAsUser: false });
  });

  it("reports neither flag when there is no resolved user", () => {
    expect(
      resolveImpersonationState({
        impersonatedUserId: IMPERSONATED,
        viewingAsUser: true,
        resolvedUserId: undefined,
      })
    ).toEqual({ isImpersonating: false, isViewingAsUser: false });
  });

  it("only treats a literal true as the view-as-user flag", () => {
    expect(
      resolveImpersonationState({
        impersonatedUserId: IMPERSONATED,
        viewingAsUser: "true",
        resolvedUserId: IMPERSONATED,
      }).isViewingAsUser
    ).toBe(false);
  });
});

describe("support access expiry", () => {
  const NOW = 1_800_000_000_000;

  it("keeps an unscoped session impersonating", () => {
    expect(
      resolveImpersonationState({
        impersonatedUserId: IMPERSONATED,
        viewingAsUser: undefined,
        resolvedUserId: IMPERSONATED,
        supportAccessExpiresAt: undefined,
        now: NOW,
      }).isImpersonating
    ).toBe(true);
  });

  it("keeps a scoped session impersonating until its expiry", () => {
    expect(
      resolveImpersonationState({
        impersonatedUserId: IMPERSONATED,
        viewingAsUser: true,
        resolvedUserId: IMPERSONATED,
        supportAccessExpiresAt: NOW + 1,
        now: NOW,
      })
    ).toEqual({ isImpersonating: true, isViewingAsUser: true });
  });

  it("stops impersonating once the scoped session expires", () => {
    expect(
      resolveImpersonationState({
        impersonatedUserId: IMPERSONATED,
        viewingAsUser: true,
        resolvedUserId: IMPERSONATED,
        supportAccessExpiresAt: NOW,
        now: NOW,
      })
    ).toEqual({ isImpersonating: false, isViewingAsUser: false });
  });

  it("treats a malformed expiry as expired", () => {
    expect(isSupportAccessExpired("tomorrow", NOW)).toBe(true);
    expect(isSupportAccessExpired(Number.NaN, NOW)).toBe(true);
    expect(isSupportAccessExpired(null, NOW)).toBe(true);
  });
});

describe("support access decision", () => {
  const ORIGIN = "https://app.example";
  const policy = (path: string, orgSlugs: unknown = ["a"], method = "GET") =>
    supportAccessPolicy({ orgSlugs, url: new URL(`${ORIGIN}${path}`), method });
  const decide = (path: string, orgSlugs: unknown = ["a"], method = "GET") =>
    policy(path, orgSlugs, method).type;

  it("allows the session's org pages and org resource routes", () => {
    expect(decide("/orgs/a")).toBe("allow");
    expect(decide("/orgs/a/settings")).toBe("allow");
    expect(decide("/orgs/a/projects")).toBe("allow");
  });

  // Catches: a project from another org named under the session's org slug.
  it("resolves a project named under an org path against that path's org", () => {
    expect(policy("/resources/orgs/a/projects/P1/env/dev", ["a", "b"], "POST")).toEqual({
      type: "resolve",
      refs: [{ kind: "projectSlug", value: "P1" }],
      fields: {},
      slugs: ["a"],
      homeSlug: "a",
    });
    expect(policy("/orgs/b/projects/p")).toMatchObject({ type: "deny" });
    // Redirects back into /orgs/<slug>/projects/..., which is checked there.
    expect(policy("/orgs/a/projects/v3/proj_1")).toEqual({ type: "allow" });
    // Where the org's home sends an org with no project: a page, not a project.
    expect(policy("/orgs/a/projects/new")).toEqual({ type: "allow" });
  });

  it("denies other orgs", () => {
    expect(decide("/orgs/b/projects/p")).toBe("deny");
    expect(decide("/orgs/ab")).toBe("deny");
    expect(decide("/resources/orgs/b/x")).toBe("deny");
  });

  // Catches: an ID-keyed route admitted without resolving its org.
  it("sends ID-keyed routes to be resolved by the ids they name, with the ids' case kept", () => {
    expect(policy("/resources/taskruns/run_Ab1/cancel", ["a"], "POST")).toEqual({
      type: "resolve",
      refs: [{ kind: "run", value: "run_Ab1" }],
      fields: {},
      slugs: ["a"],
      homeSlug: "a",
    });
    expect(policy("/resources/b/subscription/portal")).toMatchObject({
      refs: [{ kind: "orgSlug", value: "b" }],
    });
    expect(policy("/resources/proj1/deployments/skew-protection-threshold")).toMatchObject({
      refs: [{ kind: "projectId", value: "proj1" }],
      fields: { environmentId: "environmentId" },
    });
    expect(policy("/resources/metric", ["a"], "POST")).toMatchObject({
      refs: [],
      fields: {
        organizationId: "organizationId",
        projectId: "projectId",
        environmentId: "environmentId",
      },
    });
  });

  // Catches: scoped reads trusting the org or project their query names.
  it("resolves the notification and changelog reads by the org and project they name", () => {
    expect(policy("/resources/platform-notifications?organizationId=o&projectId=p")).toEqual({
      type: "resolve",
      refs: [],
      fields: { organizationId: "organizationId", projectId: "projectId" },
      slugs: ["a"],
      homeSlug: "a",
      orNone: true,
    });
    expect(policy("/resources/platform-changelogs")).toMatchObject({ type: "resolve" });
    expect(decide("/resources/platform-notifications/n_1/dismiss", ["a"], "POST")).toBe("allow");
  });

  // Catches: a run route under the session's org path reading another org's run.
  it("resolves a run named under an org path against that path's org", () => {
    const run = (path: string) => policy(path, ["a", "b"]);
    expect(run("/orgs/a/projects/p/env/prod/runs/run_Ab1")).toEqual({
      type: "resolve",
      refs: [
        { kind: "projectSlug", value: "p" },
        { kind: "run", value: "run_Ab1" },
      ],
      fields: {},
      slugs: ["a"],
      homeSlug: "a",
    });
    expect(run("/resources/orgs/b/projects/p/env/prod/runs/run_1/trace-chunk")).toMatchObject({
      refs: [
        { kind: "projectSlug", value: "p" },
        { kind: "run", value: "run_1" },
      ],
      slugs: ["b"],
    });
    expect(run("/orgs/a/projects/p/runs/run_1")).toMatchObject({ type: "resolve" });
    const projectOnly = { refs: [{ kind: "projectSlug", value: "p" }], slugs: ["a"] };
    expect(run("/orgs/a/projects/p/env/prod/runs")).toMatchObject(projectOnly);
    expect(run("/resources/orgs/a/projects/p/env/prod/runs/bulkaction")).toMatchObject(projectOnly);
    expect(run("/orgs/c/projects/p/env/prod/runs/run_1")).toMatchObject({ type: "deny" });
  });

  it("denies any other route outside /orgs/<slug>, wherever it's called from", () => {
    expect(decide("/resources/feedback", ["a"], "POST")).toBe("deny");
    expect(decide("/resources/docs/me")).toBe("deny");
    expect(decide("/mcp/confirm/abc")).toBe("deny");
    expect(decide("/resources/something-new")).toBe("deny");
  });

  it("lets the customer's account pages be viewed but not changed", () => {
    expect(decide("/account/tokens")).toBe("allow");
    expect(decide("/account/security")).toBe("allow");
    expect(decide("/account/tokens", ["a"], "POST")).toBe("deny");
    expect(decide("/account", ["a"], "POST")).toBe("deny");
  });

  // Catches: a grantee's step-up check bouncing back to the org, so it can never be passed.
  it("allows the staff member's own MFA check", () => {
    expect(decide("/mfa/verify")).toBe("allow");
    expect(decide("/mfa/verify", ["a"], "POST")).toBe("allow");
    expect(decide("/mfa/setup")).toBe("deny");
  });

  it("never allows account-level changes", () => {
    expect(decide("/account/authorization-code/abc")).toBe("deny");
    expect(decide("/resources/account/mfa/setup")).toBe("deny");
    expect(decide("/resources/account/session-duration", ["a"], "POST")).toBe("deny");
    expect(decide("/orgs/new")).toBe("deny");
    expect(decide("/projects/new")).toBe("deny");
  });

  // Catches: a short link redirecting to another org's pages, which names them in its Location.
  it("resolves pasted short links by the ids they name before they redirect", () => {
    const refs = (path: string) => {
      const answer = policy(path);
      return answer.type === "resolve" ? answer.refs : answer.type;
    };
    expect(refs("/runs/run_123")).toEqual([{ kind: "run", value: "run_123" }]);
    expect(refs("/deployments/dep_1")).toEqual([{ kind: "deployment", value: "dep_1" }]);
    expect(refs("/projects/proj_1")).toEqual([{ kind: "projectRef", value: "proj_1" }]);
    expect(refs("/projects/proj_1/ai-help")).toEqual([{ kind: "projectRef", value: "proj_1" }]);
    expect(refs("/projects/v3/proj_1")).toEqual([{ kind: "projectRef", value: "proj_1" }]);
    expect(refs("/projects/v3/proj_1/runs")).toEqual([{ kind: "projectRef", value: "proj_1" }]);
    // These look the run or deployment up inside the project, so the project decides the org.
    expect(refs("/projects/v3/proj_1/runs/run_1")).toEqual([
      { kind: "projectRef", value: "proj_1" },
    ]);
    expect(refs("/projects/v3/proj_1/deployments/42")).toEqual([
      { kind: "projectRef", value: "proj_1" },
    ]);
    expect(refs("/projects/v3/proj_1/test")).toEqual([{ kind: "projectRef", value: "proj_1" }]);
    expect(refs("/projects/v3/proj_1/dashboards/d_1")).toEqual([
      { kind: "projectRef", value: "proj_1" },
    ]);
    expect(decide("/_/org/project/env")).toBe("allow");
    expect(decide("/projects/v3/proj_1/metrics")).toBe("deny");
  });

  it("sends / to the session's org instead of the customer's last-used org", () => {
    expect(policy("/")).toEqual({ type: "deny", reason: "outside_session", homeSlug: "a" });
  });

  it("marks never-allowed paths so the session's org can't redirect into a loop", () => {
    const reason = (path: string) => {
      const decision = policy(path);
      return decision.type === "deny" ? decision.reason : undefined;
    };
    expect(reason("/confirm-basic-details")).toBe("never_allowed");
    expect(reason("/orgs/new")).toBe("never_allowed");
    expect(reason("/orgs/b")).toBe("outside_session");
  });

  it("matches paths the way the router does, ignoring case and percent-encoding", () => {
    expect(decide("/ORGS/b/projects")).toBe("deny");
    expect(decide("/%6Frgs/b")).toBe("deny");
    expect(decide("/Resources/orgs/b/x")).toBe("deny");
    expect(decide("/ACCOUNT/tokens", ["a"], "POST")).toBe("deny");
    expect(decide("/%61ccount/tokens", ["a"], "POST")).toBe("deny");
    expect(decide("/Resources/Account/mfa/setup")).toBe("deny");
    expect(decide("/INVITE-accept")).toBe("deny");
    expect(decide("/Orgs/A/projects")).toBe("allow");
    expect(decide("/Resources/TaskRuns/run_1/cancel")).toBe("resolve");
  });

  it("denies paths that don't decode", () => {
    expect(decide("/orgs/a/%E0%A4%A")).toBe("deny");
  });

  it("keeps an encoded slash inside one segment, like the router", () => {
    expect(decide("/orgs%2Fa/projects")).toBe("deny");
  });

  it("keeps the exit and admin paths reachable", () => {
    expect(decide("/@")).toBe("allow");
    expect(decide("/admin")).toBe("allow");
    expect(decide("/logout")).toBe("allow");
    expect(decide("/resources/impersonation")).toBe("allow");
    expect(decide("/resources/impersonation/view-as")).toBe("allow");
    expect(decide("/resources/impersonationx")).toBe("deny");
  });

  it("denies everything but the exit paths when the cookie has no org list", () => {
    expect(decide("/orgs/a", null)).toBe("deny");
    expect(decide("/resources/metric", null, "POST")).toBe("deny");
    expect(decide("/@", null)).toBe("allow");
    expect(decide("/orgs/a", "a")).toBe("deny");
    expect(decide("/orgs/a", [])).toBe("deny");
  });

  it("stops impersonating outside the session", () => {
    expect(
      resolveImpersonationState({
        impersonatedUserId: IMPERSONATED,
        viewingAsUser: undefined,
        resolvedUserId: IMPERSONATED,
        supportAccess: { type: "deny", reason: "outside_session", homeSlug: "a" },
      }).isImpersonating
    ).toBe(false);
  });
});

describe("resolved support access", () => {
  const resolve = {
    type: "resolve" as const,
    refs: [],
    fields: {},
    slugs: ["a", "b"],
    homeSlug: "a",
  };

  it("allows only when every id lands in one of the session's orgs", () => {
    expect(decideResolved(resolve, ["a"]).type).toBe("allow");
    expect(decideResolved(resolve, ["a", "B"]).type).toBe("allow");
    // Catches: a body naming the session's org but acting on another org's project.
    expect(decideResolved(resolve, ["a", "c"])).toEqual({
      type: "deny",
      reason: "outside_session",
      homeSlug: "a",
    });
  });

  it("refuses an id that names nothing, and a request that names no org at all", () => {
    expect(decideResolved(resolve, ["a", undefined])).toMatchObject({ reason: "org_unresolved" });
    expect(decideResolved(resolve, [])).toMatchObject({ reason: "org_unresolved" });
  });

  it("allows a request naming no org only where the rule says so", () => {
    const orNone = { ...resolve, orNone: true };
    expect(decideResolved(orNone, []).type).toBe("allow");
    expect(decideResolved(orNone, ["c"])).toMatchObject({ reason: "outside_session" });
    expect(decideResolved(orNone, [undefined])).toMatchObject({ reason: "org_unresolved" });
  });

  it("collects every value of every field, and refuses a value that isn't an id", () => {
    const fields = { projectId: "projectId", environmentId: "environmentId" } as const;
    const query = new URLSearchParams("projectId=p1&environmentId=e1&environmentId=e2");
    const body: Record<string, unknown> = { projectId: "p2" };
    expect(
      fieldRefs(fields, [(n) => query.getAll(n), (n) => (n in body ? [body[n]] : [])])
    ).toEqual([
      { kind: "projectId", value: "p1" },
      { kind: "projectId", value: "p2" },
      { kind: "environmentId", value: "e1" },
      { kind: "environmentId", value: "e2" },
    ]);
    expect(fieldRefs(fields, [() => [42]])).toBeUndefined();
    expect(fieldRefs(fields, [() => [""]])).toBeUndefined();
    expect(fieldRefs(fields, [() => [null]])).toBeUndefined();
  });
});
