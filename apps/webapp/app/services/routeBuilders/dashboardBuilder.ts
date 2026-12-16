// Client-safe shim for the dashboard route builder. The actual server
// implementation lives in dashboardBuilder.server.ts; the wrappers here
// just return closures that lazily import that impl on first invocation.
//
// Why split: routes use `export const loader = dashboardLoader(...)` at
// module top-level. Remix's dev build preserves the top-level call when
// resolving the loader export, so the import target needs to exist on
// the client even though the closure body never executes there. A
// `.server.ts` file is excluded from the client bundle, which would
// resolve `dashboardLoader` to undefined and crash with
// "dashboardLoader is not a function" on first navigation. Keeping this
// file non-`.server` puts the wrappers in the client bundle as
// effectively no-op closures (they're never called there), and the
// closure body's dynamic import only resolves at server runtime.

import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/server-runtime";
import type { StaffCapability } from "@trigger.dev/plugins";
import type { RbacAbility, RbacResource } from "@trigger.dev/rbac";
import type { z } from "zod";
import type { RequestFeatureName } from "../requestFeature.server";

type AnyZodSchema = z.ZodType;

type InferZod<T> = T extends z.ZodFirstPartySchemaTypes | z.ZodDiscriminatedUnion<any, any>
  ? z.infer<T>
  : undefined;

export type SessionUser = {
  id: string;
  email: string;
  name: string | null;
  displayName: string | null;
  avatarUrl: string | null;
  admin: boolean;
  confirmedBasicDetails: boolean;
  isImpersonating: boolean;
};

// `requireSuper: true` enforces ability.canSuper(). Otherwise an explicit
// action + resource pair is checked via ability.can(...). On failure the
// builder throws a permission-denied 403, rendered as the permission panel by
// the nearest route ErrorBoundary (RouteErrorDisplay), unless
// `unauthorizedRedirect` is set; `message` customizes the panel copy.
//
// `orStaff` also lets in a non-admin whose staff access grant holds the capability, or any of a
// list of them. Org capabilities act in the org the route's own `orgId` or `organizationId` param
// names; a route without one refuses. "LISTS" opens the admin lists to anyone who may see at least
// one org there; "STAFF" opens the admin layout to them and to staff who may request grants. The
// check uses the signed-in staff member, never an impersonated user, and actions stay wrapped in
// the admin audit. Every `requireSuper` route sets `orStaff`, or `adminOnly` with the reason no
// grant may open it: test/adminRouteCapabilities.test.ts fails otherwise.
export type StaffRouteAccess = StaffCapability | "LISTS" | "STAFF";

export type AuthorizationOption =
  | {
      requireSuper: true;
      orStaff?: StaffRouteAccess | readonly StaffRouteAccess[];
      adminOnly?: string;
      message?: string;
    }
  | {
      action: string;
      resource: RbacResource | RbacResource[];
      message?: string;
    };

// Plugin-side scope: whatever the route's `context` returns must include
// these (or just be `{}` when the route doesn't scope by org/project).
// rbac.authenticateSession reads them off the value to filter UserRole.
type AuthScope = { organizationId?: string; projectId?: string };

export type DashboardLoaderOptions<TParams, TSearchParams, TContext extends AuthScope> = {
  params?: TParams;
  searchParams?: TSearchParams;
  // Resolves any per-request data the handler + auth check both need
  // (typically org/project lookups from URL params). The returned object
  // is fed to `rbac.authenticateSession` as the auth scope AND passed
  // through to the handler in `args.context`, so the route does each
  // lookup once.
  context?: (params: InferZod<TParams>, request: Request) => TContext | Promise<TContext>;
  authorization?: AuthorizationOption;
  // Where to send unauthenticated requests. Defaults to /login with a
  // redirectTo back to the original path.
  loginRedirect?: string;
  // Where to send users who pass auth but fail the ability check. Defaults
  // to "/" (the home page).
  unauthorizedRedirect?: string;
  // With `requireSuper`: answer a non-admin with 404 instead of the redirect home, so the route's
  // loader and action don't reveal that they exist.
  notFoundWhenUnauthorized?: boolean;
  // A chrome-only layout: it still gates, but its load isn't recorded; the page under it is.
  layout?: boolean;
  // Opt-in metrics label for the request and its ClickHouse queries.
  feature?: RequestFeatureName;
};

export type DashboardLoaderHandlerArgs<TParams, TSearchParams, TContext> = {
  params: InferZod<TParams>;
  searchParams: InferZod<TSearchParams>;
  user: SessionUser;
  ability: RbacAbility;
  context: TContext;
  request: Request;
};

export function dashboardLoader<
  TParams extends AnyZodSchema | undefined = undefined,
  TSearchParams extends AnyZodSchema | undefined = undefined,
  TContext extends AuthScope = AuthScope,
  TReturn extends Response = Response,
>(
  options: DashboardLoaderOptions<TParams, TSearchParams, TContext>,
  handler: (args: DashboardLoaderHandlerArgs<TParams, TSearchParams, TContext>) => Promise<TReturn>
) {
  const run = async ({ request, params }: LoaderFunctionArgs): Promise<TReturn> => {
    // Server-only — see comment at top. Node caches the module after the
    // first call, so the dynamic import is effectively free past warmup.
    const { authenticateAndAuthorize } = await import("./dashboardBuilder.server");
    const { withRequestFeature } = await import("../requestFeature.server");

    return withRequestFeature(options.feature, async () => {
      const result = await authenticateAndAuthorize(request, params, options);
      if (!result.ok) throw result.response;

      return handler({
        params: result.params as InferZod<TParams>,
        searchParams: result.searchParams as InferZod<TSearchParams>,
        user: result.user,
        ability: result.ability,
        context: result.context as TContext,
        request,
      });
    });
  };

  return async function loader(args: LoaderFunctionArgs): Promise<TReturn> {
    if (!(options.authorization && "requireSuper" in options.authorization) || options.layout)
      return run(args);
    // A page a staff grant opens is a use of that grant, so it's recorded with it.
    const { withAdminAudit } = await import("../adminAudit/adminAudit.server");
    return withAdminAudit(run, { onlyGranted: true })(args);
  };
}

export type DashboardActionOptions<TParams, TSearchParams, TContext extends AuthScope> = Omit<
  DashboardLoaderOptions<TParams, TSearchParams, TContext>,
  "feature"
>;

export type DashboardActionHandlerArgs<TParams, TSearchParams, TContext> =
  DashboardLoaderHandlerArgs<TParams, TSearchParams, TContext>;

export function dashboardAction<
  TParams extends AnyZodSchema | undefined = undefined,
  TSearchParams extends AnyZodSchema | undefined = undefined,
  TContext extends AuthScope = AuthScope,
  TReturn extends Response = Response,
>(
  options: DashboardActionOptions<TParams, TSearchParams, TContext>,
  handler: (args: DashboardActionHandlerArgs<TParams, TSearchParams, TContext>) => Promise<TReturn>
) {
  const run = async ({ request, params }: ActionFunctionArgs): Promise<TReturn> => {
    const { authenticateAndAuthorize } = await import("./dashboardBuilder.server");
    const result = await authenticateAndAuthorize(request, params, options);
    if (!result.ok) throw result.response;

    return handler({
      params: result.params as InferZod<TParams>,
      searchParams: result.searchParams as InferZod<TSearchParams>,
      user: result.user,
      ability: result.ability,
      context: result.context as TContext,
      request,
    });
  };

  return async function action(args: ActionFunctionArgs): Promise<TReturn> {
    if (!(options.authorization && "requireSuper" in options.authorization) || options.layout)
      return run(args);
    const { withAdminAudit } = await import("../adminAudit/adminAudit.server");
    return withAdminAudit(run)(args);
  };
}
