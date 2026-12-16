import { Outlet } from "@remix-run/react";
import { typedjson } from "remix-typedjson";
import { dashboardLoader } from "~/services/routeBuilders/dashboardBuilder";

// Chrome only: each child route asks for its own capability. Layout loaders see the child's params,
// so BACK_OFFICE_VIEW passes on the org page of an org the grantee holds it in.
export const loader = dashboardLoader(
  {
    authorization: {
      requireSuper: true,
      orStaff: ["BACK_OFFICE_VIEW", "PLATFORM_DIRECTORY", "PLATFORM_CONFIG", "PLATFORM_SECURITY"],
    },
    notFoundWhenUnauthorized: true,
    layout: true,
  },
  async () => {
    return typedjson({});
  }
);

export default function BackOfficeLayout() {
  return (
    <main
      aria-labelledby="primary-heading"
      className="flex h-full min-w-0 flex-1 flex-col overflow-y-auto px-4 pb-4 lg:order-last"
    >
      <Outlet />
    </main>
  );
}
