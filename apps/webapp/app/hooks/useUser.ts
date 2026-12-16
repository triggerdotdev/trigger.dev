import { type UIMatch } from "@remix-run/react";
import type { UserWithDashboardPreferences } from "~/models/user.server";
import { type loader } from "~/root";
import { type loader as orgLoader } from "~/routes/_app.orgs.$organizationSlug/route";
import { useChanged } from "./useChanged";
import { useTypedMatchesData } from "./useTypedMatchData";
import { useIsImpersonating } from "./useOrganizations";

export type User = UserWithDashboardPreferences;

export function useOptionalUser(matches?: UIMatch[]): User | undefined {
  const routeMatch = useTypedMatchesData<typeof loader>({
    id: "root",
    matches,
  });

  return routeMatch?.user ?? undefined;
}

export function useUser(matches?: UIMatch[]): User {
  const maybeUser = useOptionalUser(matches);
  if (!maybeUser) {
    throw new Error(
      "No user found in root loader, but user is required by useUser. If user is optional, try useOptionalUser instead."
    );
  }
  return maybeUser;
}

export function useUserChanged(callback: (user: User | undefined) => void) {
  const user = useOptionalUser();
  useChanged(user, callback);
}

/**
 * Whether the admin has switched to "view as user" for the current
 * impersonation session. Display only — see `hasAdminDisplayAccess`.
 */
export function useIsViewingAsUser(matches?: UIMatch[]): boolean {
  const routeMatch = useTypedMatchesData<typeof loader>({
    id: "root",
    matches,
  });

  return routeMatch?.isViewingAsUser === true;
}

export function useHasAdminAccess(matches?: UIMatch[]): boolean {
  const user = useOptionalUser(matches);
  const isImpersonating = useIsImpersonating(matches);
  const isViewingAsUser = useIsViewingAsUser(matches);
  const routeMatch = useTypedMatchesData<typeof loader>({
    id: "root",
    matches,
  });

  // Inside an org, a staff grant holding ORG_ADMIN_UI there sees the same views.
  const orgMatch = useTypedMatchesData<typeof orgLoader>({
    id: "routes/_app.orgs.$organizationSlug",
    matches,
  });

  if (routeMatch?.adminDashboardEnabled === false) return false;

  // Inside an org the server decided (`hasOrgAdminAccess`): an impersonating grantee without
  // ORG_ADMIN_UI gets the member's view. Outside one, impersonating still shows admin UI (display only).
  const orgAdminAccess = orgMatch ? orgMatch.hasOrgAdminAccess === true : isImpersonating;
  return (Boolean(user?.admin) || orgAdminAccess) && !isViewingAsUser;
}
