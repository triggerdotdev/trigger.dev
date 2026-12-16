import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/server-runtime";
import { STAFF_ACCESS_PAGE } from "@trigger.dev/plugins";
import { Form } from "@remix-run/react";
import { redirect, typedjson, useTypedActionData, useTypedLoaderData } from "remix-typedjson";
import { adminLinkHref } from "~/components/admin/backOffice/adminLinks";
import { PLUGIN_INTENT_PREFIX } from "~/components/admin/backOffice/PluginPanelSection";
import { PluginPageView, SAVED_QUERY_KEY } from "~/components/admin/backOffice/PluginPageView";
import { Button } from "~/components/primitives/Buttons";
import { Callout } from "~/components/primitives/Callout";
import { Header1 } from "~/components/primitives/Headers";
import { requireAdminDashboardEnabled } from "~/models/admin.server";
import { pluginActionFields } from "~/services/adminPluginPages.server";
import { withAdminAudit } from "~/services/adminAudit/adminAudit.server";
import { noteAdminRequest } from "~/services/adminAudit/adminAuditContext.server";
import { getImpersonationId } from "~/services/impersonation.server";
import { requireUserId } from "~/services/session.server";
import { requireStaffAccessPage } from "~/services/staffAccessPages.server";
import { pageMeta } from "~/utils/pageTitle";

// Inside the admin layout, which also lets in the staff this page's own `pageAccess` admits.

export const meta = pageMeta("Staff access");

function pageQuery(url: URL): Record<string, string> {
  const query = Object.fromEntries(url.searchParams);
  delete query[SAVED_QUERY_KEY];
  return query;
}

export async function loader({ request }: LoaderFunctionArgs) {
  // Grants are managed as yourself: inside a Support Access session the page says how to get out,
  // and shows nothing else. Only staff and admins can be in a session.
  requireAdminDashboardEnabled();
  await requireUserId(request);
  if (await getImpersonationId(request)) return typedjson({ page: null });
  const { controller, userId } = await requireStaffAccessPage(request);
  const page = await controller.adminPage({
    path: STAFF_ACCESS_PAGE,
    query: pageQuery(new URL(request.url)),
    adminUserId: userId,
  });
  if (!page) throw new Response("Not Found", { status: 404 });
  return typedjson({ page });
}

// Requests, approvals and revokes are recorded by admin audit with their form fields.
export const action = withAdminAudit(async ({ request }: ActionFunctionArgs) => {
  const { controller, userId } = await requireStaffAccessPage(request);
  noteAdminRequest(request, { captureBody: true });
  const formData = await request.formData();
  const intent = formData.get("intent");
  const actionKey = String(formData.get("actionKey") ?? "");
  if (typeof intent !== "string" || !intent.startsWith(PLUGIN_INTENT_PREFIX)) {
    return typedjson({ actionKey, errors: { intent: ["Unknown action."] } }, { status: 400 });
  }

  // The plugin re-checks who may do what: staff request, approvers approve.
  const result = await controller.handleAdminAction({
    adminUserId: userId,
    intent: intent.slice(PLUGIN_INTENT_PREFIX.length),
    fields: pluginActionFields(formData),
  });
  if (!result.ok) {
    // Refusals are recorded too, with the 400 status and the form fields.
    return typedjson(
      { actionKey, errors: result.errors as Record<string, string[] | undefined> },
      { status: 400 }
    );
  }

  // The grant the action created or changed, so its audit event names it (ids only).
  if (result.audit) noteAdminRequest(request, { captureBody: false, result: result.audit });

  const url = new URL(request.url);
  const target = result.redirectTo
    ? new URL(adminLinkHref(result.redirectTo), url)
    : new URL(url.pathname, url);
  target.searchParams.set(SAVED_QUERY_KEY, result.message ?? "Saved.");
  return redirect(`${target.pathname}${target.search}`);
});

export default function StaffAccessPage() {
  const { page } = useTypedLoaderData<typeof loader>();
  const actionData = useTypedActionData<typeof action>();
  if (!page) return <InSupportAccess />;
  return (
    <main className="flex h-full min-w-0 flex-1 flex-col overflow-y-auto px-4 pb-4">
      <PluginPageView page={page} result={actionData ?? null} />
    </main>
  );
}

function InSupportAccess() {
  return (
    <main className="flex h-full min-w-0 flex-1 flex-col overflow-y-auto px-4 pb-4">
      <div className="flex flex-col gap-6 py-4">
        <Header1>Staff access</Header1>
        <Callout
          variant="warning"
          cta={
            <Form method="delete" action="/resources/impersonation">
              <Button type="submit" variant="secondary/small">
                Exit Support Access
              </Button>
            </Form>
          }
        >
          You're in a Support Access session. Exit Support Access to manage your staff access.
        </Callout>
      </div>
    </main>
  );
}
