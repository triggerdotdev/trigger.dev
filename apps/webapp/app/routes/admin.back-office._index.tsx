import { typedjson, useTypedLoaderData } from "remix-typedjson";
import { adminLinkHref } from "~/components/admin/backOffice/adminLinks";
import { LinkButton } from "~/components/primitives/Buttons";
import { Header2 } from "~/components/primitives/Headers";
import { Paragraph } from "~/components/primitives/Paragraph";
import { listedAdminPages } from "~/services/adminPluginPages.server";
import { dashboardLoader } from "~/services/routeBuilders/dashboardBuilder";

export const loader = dashboardLoader({ authorization: { requireSuper: true } }, async () => {
  return typedjson({ pluginPages: await listedAdminPages() });
});

export default function BackOfficeIndex() {
  const { pluginPages } = useTypedLoaderData<typeof loader>();
  return (
    <div className="flex flex-col items-start gap-3 py-6">
      <Header2>Back office</Header2>
      <Paragraph variant="base" className="max-w-prose">
        Back-office actions are applied to a single organization. Pick an org from the Organizations
        tab to open its detail page.
      </Paragraph>
      <div className="flex flex-wrap items-center gap-2">
        <LinkButton to="/admin/orgs" variant="primary/medium">
          Pick an organization
        </LinkButton>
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
