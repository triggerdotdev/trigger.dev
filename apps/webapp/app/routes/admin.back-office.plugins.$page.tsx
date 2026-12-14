import { Link, useNavigation, useSearchParams } from "@remix-run/react";
import { Fragment, useEffect } from "react";
import { redirect, typedjson, useTypedActionData, useTypedLoaderData } from "remix-typedjson";
import { z } from "zod";
import { adminLinkHref } from "~/components/admin/backOffice/adminLinks";
import {
  PLUGIN_INTENT_PREFIX,
  PluginActionButton,
  PluginPanelSection,
} from "~/components/admin/backOffice/PluginPanelSection";
import { LinkButton } from "~/components/primitives/Buttons";
import { Header1 } from "~/components/primitives/Headers";
import { Paragraph } from "~/components/primitives/Paragraph";
import { InfoIconTooltip } from "~/components/primitives/Tooltip";
import {
  performAdminPageAction,
  pluginActionFields,
  renderAdminPage,
  requirePluginAdmin,
} from "~/services/adminPluginPages.server";
import { dashboardAction, dashboardLoader } from "~/services/routeBuilders/dashboardBuilder";

const SAVED_QUERY_KEY = "saved";

const ParamsSchema = z.object({ page: z.string() });

/** The page's query string as the plugin sees it: without the host's own keys. */
function pageQuery(url: URL): Record<string, string> {
  const query = Object.fromEntries(url.searchParams);
  delete query[SAVED_QUERY_KEY];
  return query;
}

export const loader = dashboardLoader(
  // A non-admin gets a 404, never a redirect that would show the page exists.
  { authorization: { requireSuper: true }, notFoundWhenUnauthorized: true, params: ParamsSchema },
  async ({ user, params, request }) => {
    const adminUserId = await requirePluginAdmin(request, user);
    const page = await renderAdminPage(params.page, pageQuery(new URL(request.url)), adminUserId);
    if (!page) throw new Response("Not Found", { status: 404 });
    return typedjson({ page });
  }
);

export const action = dashboardAction(
  // A non-admin gets a 404, never a redirect that would show the page exists.
  { authorization: { requireSuper: true }, notFoundWhenUnauthorized: true, params: ParamsSchema },
  async ({ user, params, request }) => {
    const adminUserId = await requirePluginAdmin(request, user);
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
  const navigation = useNavigation();
  const isSubmitting =
    navigation.state !== "idle" &&
    String(navigation.formData?.get("intent") ?? "").startsWith(PLUGIN_INTENT_PREFIX);
  const result = actionData ?? null;

  const [searchParams, setSearchParams] = useSearchParams();
  const savedMessage = result ? null : searchParams.get(SAVED_QUERY_KEY);

  // Dismiss the "saved" message after a few seconds, as the org page does.
  useEffect(() => {
    if (!savedMessage) return;
    const t = setTimeout(() => {
      setSearchParams(
        (prev) => {
          prev.delete(SAVED_QUERY_KEY);
          return prev;
        },
        { replace: true, preventScrollReset: true }
      );
    }, 3000);
    return () => clearTimeout(t);
  }, [savedMessage, setSearchParams]);

  return (
    <div className="flex flex-col gap-6 py-4">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
        <div className="flex min-w-0 flex-col gap-1">
          {page.breadcrumbs && page.breadcrumbs.length > 0 && (
            <Paragraph variant="small" className="text-text-dimmed">
              {page.breadcrumbs.map((crumb, index) => (
                <Fragment key={`${crumb.label}-${index}`}>
                  {index > 0 && " / "}
                  <Link
                    to={adminLinkHref(crumb.link)}
                    className="transition-colors hover:text-text-bright focus-visible:focus-custom"
                  >
                    {crumb.label}
                  </Link>
                </Fragment>
              ))}
            </Paragraph>
          )}
          <div className="flex items-center gap-2">
            <Header1 className="[overflow-wrap:anywhere]">{page.title}</Header1>
            {page.info && <InfoIconTooltip content={page.info} contentClassName="max-w-xs" />}
          </div>
          {page.description && (
            <Paragraph variant="small" className="max-w-prose text-text-dimmed">
              {page.description}
            </Paragraph>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {page.actions?.map((action) => (
            <PluginActionButton
              key={action.intent}
              action={action}
              size="medium"
              result={result}
              isSubmitting={isSubmitting}
            />
          ))}
          <LinkButton to="/admin/back-office" variant="tertiary/small">
            Back office
          </LinkButton>
        </div>
      </div>

      {savedMessage && (
        <div className="rounded-md border border-green-600/40 bg-green-600/10 px-3 py-2">
          <Paragraph variant="small" className="text-green-500">
            {savedMessage}
          </Paragraph>
        </div>
      )}

      {page.panels.map((panel, index) => (
        <PluginPanelSection
          key={`${panel.title}-${index}`}
          panel={panel}
          result={result}
          isSubmitting={isSubmitting}
        />
      ))}
    </div>
  );
}
