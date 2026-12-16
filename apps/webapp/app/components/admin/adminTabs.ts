import type { StaffRouteAccess } from "~/services/routeBuilders/dashboardBuilder";

export type AdminTab = {
  label: string;
  path: string;
  /** Active only on `path` itself, not on the pages below it. */
  end?: boolean;
  /** Carries the lists' `?search=` over. */
  search?: boolean;
  /** Who sees the tab: the `orStaff` its page's route declares. */
  access: readonly StaffRouteAccess[];
};

/** The admin layout's tabs. test/adminRouteCapabilities.test.ts checks each `access` against its route. */
export const ADMIN_TABS: readonly AdminTab[] = [
  { label: "Users", path: "/admin", search: true, access: ["LISTS"] },
  { label: "Organizations", path: "/admin/orgs", search: true, access: ["LISTS"] },
  { label: "LLM Models", path: "/admin/llm-models", access: ["PLATFORM_CONFIG"] },
  { label: "Global Feature Flags", path: "/admin/feature-flags", access: ["PLATFORM_CONFIG"] },
  { label: "Queue Metrics", path: "/admin/queue-metrics", access: ["PLATFORM_OPS"] },
  { label: "Notifications", path: "/admin/notifications", access: ["PLATFORM_CONFIG"] },
  {
    label: "Back office",
    path: "/admin/back-office",
    end: false,
    access: ["PLATFORM_DIRECTORY", "PLATFORM_CONFIG"],
  },
  { label: "Data Stores", path: "/admin/data-stores", access: ["PLATFORM_OPS"] },
  { label: "OIDC", path: "/admin/oidc", access: ["PLATFORM_SECURITY"] },
  // The access page has its own gate: anyone in the layout may open it to request a grant.
  { label: "Staff access", path: "/admin/access", access: ["STAFF"] },
];
