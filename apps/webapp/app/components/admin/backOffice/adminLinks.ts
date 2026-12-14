import type { AdminLink } from "@trigger.dev/plugins";

const ADMIN_PLUGIN_PAGES_PATH = "/admin/back-office/plugins";
export const PLUGIN_PAGE_PATH = /^[a-z0-9-]+$/;

/** The back-office URL for a plugin link. Plugins can't link outside the back office. */
export function adminLinkHref(link: AdminLink): string {
  if ("organizationId" in link) {
    return `/admin/back-office/orgs/${encodeURIComponent(link.organizationId)}`;
  }
  if (!PLUGIN_PAGE_PATH.test(link.page)) return "/admin/back-office";
  const query = new URLSearchParams(link.query ?? {}).toString();
  return `${ADMIN_PLUGIN_PAGES_PATH}/${link.page}${query ? `?${query}` : ""}`;
}
