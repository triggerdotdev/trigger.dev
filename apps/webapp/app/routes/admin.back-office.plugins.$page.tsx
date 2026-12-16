import { redirect, typedjson, useTypedActionData, useTypedLoaderData } from "remix-typedjson";
import { z } from "zod";
import { adminLinkHref } from "~/components/admin/backOffice/adminLinks";
import { PLUGIN_INTENT_PREFIX } from "~/components/admin/backOffice/PluginPanelSection";
import { PluginPageView, SAVED_QUERY_KEY } from "~/components/admin/backOffice/PluginPageView";
import {
  performAdminPageAction,
  pluginActionFields,
  renderAdminPage,
  requirePluginPageUser,
} from "~/services/adminPluginPages.server";
import { dashboardAction, dashboardLoader } from "~/services/routeBuilders/dashboardBuilder";

const ParamsSchema = z.object({ page: z.string() });

/** The page's query string as the plugin sees it: without the host's own keys. */
function pageQuery(url: URL): Record<string, string> {
  const query = Object.fromEntries(url.searchParams);
  delete query[SAVED_QUERY_KEY];
  return query;
}

export const loader = dashboardLoader(
  // A non-admin gets a 404, never a redirect that would show the page exists.
  {
    // Each plugin page asks for its own capability below; flag rules are the only pages today.
    authorization: { requireSuper: true, orStaff: "PLATFORM_CONFIG" },
    notFoundWhenUnauthorized: true,
    params: ParamsSchema,
  },
  async ({ user, params, request }) => {
    const adminUserId = await requirePluginPageUser(request, user, params.page);
    const page = await renderAdminPage(params.page, pageQuery(new URL(request.url)), adminUserId);
    if (!page) throw new Response("Not Found", { status: 404 });
    return typedjson({ page });
  }
);

export const action = dashboardAction(
  // A non-admin gets a 404, never a redirect that would show the page exists.
  {
    // Each plugin page asks for its own capability below; flag rules are the only pages today.
    authorization: { requireSuper: true, orStaff: "PLATFORM_CONFIG" },
    notFoundWhenUnauthorized: true,
    params: ParamsSchema,
  },
  async ({ user, params, request }) => {
    const adminUserId = await requirePluginPageUser(request, user, params.page);
    const formData = await request.formData();
    const intent = formData.get("intent");
    const actionKey = String(formData.get("actionKey") ?? "");
    if (typeof intent !== "string" || !intent.startsWith(PLUGIN_INTENT_PREFIX)) {
      return typedjson({ actionKey, errors: { intent: ["Unknown action."] } }, { status: 400 });
    }

    const result = await performAdminPageAction(params.page, {
      adminUserId,
      intent: intent.slice(PLUGIN_INTENT_PREFIX.length),
      fields: pluginActionFields(formData),
    });
    if (!result) throw new Response("Not Found", { status: 404 });
    if (!result.ok) {
      return typedjson(
        { actionKey, errors: result.errors as Record<string, string[] | undefined> },
        { status: 400 }
      );
    }

    const url = new URL(request.url);
    const target = result.redirectTo
      ? new URL(adminLinkHref(result.redirectTo), url)
      : new URL(url.pathname, url);
    if (!result.redirectTo) {
      for (const [key, value] of Object.entries(pageQuery(url)))
        target.searchParams.set(key, value);
    }
    target.searchParams.set(SAVED_QUERY_KEY, result.message ?? "Saved.");
    return redirect(`${target.pathname}${target.search}`);
  }
);

export default function BackOfficePluginPage() {
  const { page } = useTypedLoaderData<typeof loader>();
  const actionData = useTypedActionData<typeof action>();
  return (
    <PluginPageView
      page={page}
      result={actionData ?? null}
      backLink={{ to: "/admin/back-office", label: "Back office" }}
    />
  );
}
