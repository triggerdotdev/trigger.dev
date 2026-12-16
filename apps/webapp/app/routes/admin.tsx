import { Outlet, useLocation, useSearchParams } from "@remix-run/react";
import { typedjson, useTypedLoaderData } from "remix-typedjson";
import { AdminEnvBanner } from "~/components/admin/AdminEnvBanner";
import { ADMIN_TABS, type AdminTab } from "~/components/admin/adminTabs";
import { LinkButton } from "~/components/primitives/Buttons";
import { Callout } from "~/components/primitives/Callout";
import { Tabs } from "~/components/primitives/Tabs";
import { dashboardLoader } from "~/services/routeBuilders/dashboardBuilder";
import { isPlatformCapability, STAFF_CAPABILITIES } from "@trigger.dev/plugins";
import { getStaffAccessController, staffCapabilities } from "~/services/staffAccess.server";
import { realStaffUser, staffDirectory, staffHolds } from "~/services/staffAccessRoute.server";
import { pageMeta } from "~/utils/pageTitle";

export const meta = pageMeta("Admin");

export const loader = dashboardLoader(
  { authorization: { requireSuper: true, orStaff: "STAFF" }, layout: true },
  async ({ user, request }) => {
    // Staff see only the tabs they can open: the lists when a grant shows them an org, each
    // platform page with its capability, and grants. Admins hold every one, with no queries.
    const [directory, breakGlass, controller, ...platform] = await Promise.all([
      staffDirectory(request, user),
      breakGlassUntil(request, user),
      getStaffAccessController(),
      ...PLATFORM_TAB_CAPABILITIES.map((capability) => staffHolds(request, user, null, capability)),
    ]);
    const held = PLATFORM_TAB_CAPABILITIES.filter((_, i) => platform[i]!.level !== "none");
    const showLists = directory === "all" || directory.length > 0;
    // Without the plugin there are no grants, and the Staff access page is a 404.
    const showStaffAccess = controller !== null;
    return typedjson({ user, showLists, showStaffAccess, held, breakGlass });
  }
);

const PLATFORM_TAB_CAPABILITIES = STAFF_CAPABILITIES.filter(isPlatformCapability);

/**
 * When the real staff member's break-glass grant ends, as the grants page says it ("Dec 16, 12:49
 * AM UTC"), so every admin page can warn that edits act on every org. Null without one. The answer
 * is the same one the tabs above read, so it costs no query.
 */
async function breakGlassUntil(
  request: Request,
  user: { id: string; admin: boolean }
): Promise<string | null> {
  const realUser = await realStaffUser(request, user);
  if (!realUser || realUser.admin) return null;
  const held = (await staffCapabilities(realUser, request)).everyOrganization.BACK_OFFICE_EDIT;
  return held ? `${UTC_TIME.format(held.expiresAt)} UTC` : null;
}

const UTC_TIME = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZone: "UTC",
});

export default function Page() {
  const { showLists, showStaffAccess, held, breakGlass } = useTypedLoaderData<typeof loader>();
  const canSee = (tab: AdminTab) =>
    tab.access.some(
      (access) =>
        (access === "STAFF" && showStaffAccess) ||
        (access === "LISTS" ? showLists : (held as readonly string[]).includes(access))
    );
  const [searchParams] = useSearchParams();
  const search = searchParams.get("search");
  const searchSuffix = search ? `?search=${encodeURIComponent(search)}` : "";
  const tabs = ADMIN_TABS.filter(canSee);
  // A grantee reaches an org's back-office page from Organizations, and has no Back office tab.
  const { pathname } = useLocation();
  const orgsActive =
    pathname.startsWith("/admin/back-office/orgs/") &&
    !tabs.some((tab) => tab.path === "/admin/back-office");

  return (
    <div className="flex h-full w-full flex-col">
      <AdminEnvBanner />
      <div className="flex items-center justify-between p-4">
        <Tabs
          tabs={tabs.map((tab) => ({
            label: tab.label,
            to: tab.search ? `${tab.path}${searchSuffix}` : tab.path,
            end: tab.end,
            active: orgsActive && tab.path === "/admin/orgs",
          }))}
          layoutId={"admin"}
        />
        <LinkButton to="/" variant="tertiary/small" className="mb-4">
          Back to me
        </LinkButton>
      </div>
      {/* The grants page shows its own banner, with the End button. */}
      {breakGlass && pathname !== "/admin/access" && (
        <div className="px-4 pb-2">
          <Callout
            variant="warning"
            cta={
              <LinkButton to="/admin/access" variant="secondary/small">
                End break glass
              </LinkButton>
            }
          >
            {`Break glass is on until ${breakGlass}: every capability in every organization. End it when the incident is over.`}
          </Callout>
        </div>
      )}
      {/* min-h-0 lets the page's own scroll container bound itself to the
          space below the tabs instead of overflowing past the viewport. */}
      <div className="min-h-0 flex-1">
        <Outlet />
      </div>
    </div>
  );
}
