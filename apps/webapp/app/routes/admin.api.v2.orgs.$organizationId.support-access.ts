import { withAdminApi } from "~/services/adminApi.server";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/server-runtime";
import { json } from "@remix-run/server-runtime";
import { z } from "zod";
import { $replica, prisma } from "~/db.server";
import { env } from "~/env.server";
import { requireAdminDashboardEnabled } from "~/models/admin.server";
import { noteAdminRequest } from "~/services/adminAudit/adminAuditContext.server";
import { requireUser } from "~/services/session.server";
import { realStaffUser, requireStaffAccess } from "~/services/staffAccessRoute.server";
import { SupportAccessService } from "~/services/supportAccess.server";
import { organizationSupportAccessPath } from "~/utils/pathBuilder";
import { pendingRequestCutoff } from "~/utils/supportAccess";

const ParamsSchema = z.object({ organizationId: z.string() });
const FormSchema = z.object({ reason: z.string() });

export type SupportAccessDialogData = {
  pending: { id: string; reason: string; requestedBy: string; createdAt: string }[];
};

export type SupportAccessDialogActionData =
  | { success: true; link: string }
  | { success: false; error: string };

// Asking an org for Support Access is part of starting a session there: IMPERSONATE in that org.
async function requireImpersonator(request: Request, params: unknown) {
  requireAdminDashboardEnabled();
  const user = await requireUser(request);
  const { organizationId } = ParamsSchema.parse(params);
  await requireStaffAccess(
    request,
    user,
    organizationId,
    "IMPERSONATE",
    () => new Response("Unauthorized", { status: 403 })
  );
  noteAdminRequest(request, { captureBody: true });
  // The request is the staff member's, also when they ask from inside a Support Access session.
  const staff = await realStaffUser(request, user);
  if (!staff) throw new Response("Unauthorized", { status: 403 });
  return { user: staff, organizationId };
}

async function handleLoader({ request, params }: LoaderFunctionArgs) {
  const { organizationId } = await requireImpersonator(request, params);

  const pending = await $replica.supportAccessRequest.findMany({
    where: { organizationId, status: "PENDING", createdAt: { gt: pendingRequestCutoff() } },
    orderBy: { createdAt: "desc" },
    take: 20,
    select: {
      id: true,
      reason: true,
      createdAt: true,
      requestedBy: { select: { email: true } },
    },
  });

  return json<SupportAccessDialogData>({
    pending: pending.map((r) => ({
      id: r.id,
      reason: r.reason,
      requestedBy: r.requestedBy?.email ?? "Former Trigger.dev staff",
      createdAt: r.createdAt.toISOString(),
    })),
  });
}

const ERROR_MESSAGES = {
  reason_required: "Add a reason so the org's admins know why you need access.",
  org_not_found: "Organization not found.",
  org_allows_access: "This organization allows Support Access, so no request is needed.",
  disallowed: "This organization doesn't allow Support Access.",
  other: "Something went wrong creating the request.",
} as const;

async function handleAction({ request, params }: ActionFunctionArgs) {
  const { user, organizationId } = await requireImpersonator(request, params);
  const form = FormSchema.safeParse(Object.fromEntries(await request.formData()));
  if (!form.success) {
    return json<SupportAccessDialogActionData>(
      { success: false, error: ERROR_MESSAGES.reason_required },
      { status: 400 }
    );
  }

  const result = await new SupportAccessService(prisma)
    .createRequest({ organizationId, requestedById: user.id, reason: form.data.reason })
    .map(
      (created) =>
        `${env.PUBLIC_APP_ORIGIN ?? env.APP_ORIGIN}${organizationSupportAccessPath(created.organization)}`
    );

  if (result.isErr()) {
    return json<SupportAccessDialogActionData>(
      { success: false, error: ERROR_MESSAGES[result.error.type] },
      { status: result.error.type === "other" ? 500 : 400 }
    );
  }

  return json<SupportAccessDialogActionData>({ success: true, link: result.value });
}

export const loader = withAdminApi(handleLoader);
export const action = withAdminApi(handleAction);
