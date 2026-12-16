import { typedjson, useTypedLoaderData } from "remix-typedjson";
import { adminLinkHref } from "~/components/admin/backOffice/adminLinks";
import { LinkButton } from "~/components/primitives/Buttons";
import { Header2 } from "~/components/primitives/Headers";
import { Paragraph } from "~/components/primitives/Paragraph";
import { listedAdminPages } from "~/services/adminPluginPages.server";
import { dashboardLoader } from "~/services/routeBuilders/dashboardBuilder";
import { staffHolds } from "~/services/staffAccessRoute.server";

export const loader = dashboardLoader(
  { authorization: { requireSuper: true, orStaff: ["PLATFORM_DIRECTORY", "PLATFORM_CONFIG"] } },
  async ({ request, user }) => {
    // Directory holders pick an org; config holders open the plugin pages (flag rules).
    const [directory, pluginPages] = await Promise.all([
      staffHolds(request, user, null, "PLATFORM_DIRECTORY"),
      listedAdminPages(request, user),
    ]);
    return typedjson({ pluginPages, canPickOrg: directory.level !== "none" });
  }
);

export default function BackOfficeIndex() {
  const { pluginPages, canPickOrg } = useTypedLoaderData<typeof loader>();
  return (
    <div className="flex flex-col items-start gap-3 py-6">
      <Header2>Back office</Header2>
      <Paragraph variant="base" className="max-w-prose">
        {canPickOrg
          ? "Back-office actions are applied to a single organization. Pick an org from the Organizations tab to open its detail page."
          : "These pages apply across every organization."}
      </Paragraph>
      <div className="flex flex-wrap items-center gap-2">
        {canPickOrg && (
          <LinkButton to="/admin/orgs" variant="primary/medium">
            Pick an organization
          </LinkButton>
        )}
        {pluginPages.map((page) => (
          <LinkButton
            key={page.path}
            to={adminLinkHref({ page: page.path })}
            variant="secondary/medium"
          >
            {page.title}
          </LinkButton>
        ))}
      </div>
    </div>
  );
}
