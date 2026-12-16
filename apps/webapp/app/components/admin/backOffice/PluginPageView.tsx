import type { AdminPage } from "@trigger.dev/plugins";
import { Link, useNavigation, useSearchParams } from "@remix-run/react";
import { Fragment, useEffect, useState } from "react";
import { adminLinkHref } from "~/components/admin/backOffice/adminLinks";
import {
  PLUGIN_INTENT_PREFIX,
  PluginActionButton,
  PluginPanelSection,
} from "~/components/admin/backOffice/PluginPanelSection";
import { LinkButton } from "~/components/primitives/Buttons";
import { Callout } from "~/components/primitives/Callout";
import { Header2 } from "~/components/primitives/Headers";
import { Paragraph } from "~/components/primitives/Paragraph";
import { InfoIconTooltip } from "~/components/primitives/Tooltip";

/** The query key a page action's redirect carries its "saved" message in. */
export const SAVED_QUERY_KEY = "saved";

type PluginActionResult = { actionKey: string; errors: Record<string, string[] | undefined> };

/** A whole plugin page: its title, actions and panels. */
export function PluginPageView({
  page,
  result,
  backLink,
}: {
  page: AdminPage;
  /** The route's action data: the errors of the last action that failed. */
  result: PluginActionResult | null;
  backLink?: { to: string; label: string };
}) {
  const navigation = useNavigation();
  const isSubmitting =
    navigation.state !== "idle" &&
    String(navigation.formData?.get("intent") ?? "").startsWith(PLUGIN_INTENT_PREFIX);

  const [searchParams, setSearchParams] = useSearchParams();
  const savedParam = searchParams.get(SAVED_QUERY_KEY);
  const [shownMessage, setShownMessage] = useState(savedParam);
  const savedMessage = result ? null : shownMessage;

  // Take the "saved" message out of the URL at once, so page links and a reload don't carry it,
  // and dismiss it after a few seconds, as the org page does.
  useEffect(() => {
    if (!savedParam) return;
    // oxlint-disable-next-line react/set-state-in-effect -- The message moves from the URL into state.
    setShownMessage(savedParam);
    setSearchParams(
      (prev) => {
        prev.delete(SAVED_QUERY_KEY);
        return prev;
      },
      { replace: true, preventScrollReset: true }
    );
  }, [savedParam, setSearchParams]);
  useEffect(() => {
    if (!shownMessage) return;
    const t = setTimeout(() => setShownMessage(null), 3000);
    return () => clearTimeout(t);
  }, [shownMessage]);

  return (
    <div className="flex flex-col gap-6 py-4">
      {/* Stacked below lg, side by side above it. A flex-wrap row would instead wrap whenever the text
          gets wider, as it does when the web font loads, and push every panel down. */}
      <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between lg:gap-4">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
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
            <Header2 className="[overflow-wrap:anywhere]">{page.title}</Header2>
            {page.info && <InfoIconTooltip content={page.info} contentClassName="max-w-xs" />}
          </div>
          {page.description && (
            <Paragraph variant="small" className="max-w-prose text-text-dimmed">
              {page.description}
            </Paragraph>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2 lg:shrink-0">
          {page.actions?.map((action) => (
            <PluginActionButton
              key={action.intent}
              action={action}
              size="medium"
              result={result}
              isSubmitting={isSubmitting}
            />
          ))}
          {backLink && (
            <LinkButton to={backLink.to} variant="tertiary/small">
              {backLink.label}
            </LinkButton>
          )}
        </div>
      </div>

      {/* Out of the page flow: it goes away on a timer, and in flow it would push the panels down
          and pull them back up. */}
      {savedMessage && (
        <div
          role="status"
          className="fixed bottom-4 right-4 z-50 max-w-sm rounded-md border border-green-600/40 bg-background-bright px-3 py-2 shadow-lg animate-in fade-in"
        >
          <Paragraph variant="small" className="text-green-500">
            {savedMessage}
          </Paragraph>
        </div>
      )}

      {page.notice && (
        <Callout
          variant={page.notice.tone === "warning" ? "warning" : "info"}
          cta={
            page.notice.actions && page.notice.actions.length > 0 ? (
              <div className="flex items-center gap-2">
                {page.notice.actions.map((action) => (
                  <PluginActionButton
                    key={action.intent}
                    action={action}
                    size="small"
                    result={result}
                    isSubmitting={isSubmitting}
                  />
                ))}
              </div>
            ) : undefined
          }
        >
          {page.notice.text}
        </Callout>
      )}

      {page.panels.map((panel, index) => (
        <PluginPanelSection
          key={`${panel.title}-${index}`}
          panel={panel}
          result={result}
          isSubmitting={isSubmitting}
          plain
        />
      ))}
    </div>
  );
}
