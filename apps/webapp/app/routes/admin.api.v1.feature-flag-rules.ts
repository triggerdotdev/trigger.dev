import type { ActionFunctionArgs } from "@remix-run/server-runtime";
import { json } from "@remix-run/server-runtime";
import { z } from "zod";
import { withAdminApi } from "~/services/adminApi.server";
import { requireAdminApiRequest } from "~/services/personalAccessToken.server";
import { getFeatureFlagRulesController } from "~/v3/featureFlagRules.server";

const ActionSchema = z.object({
  intent: z.string().min(1),
  // Form fields are strings. A JSON body may send other values; they are passed as JSON text,
  // which is how the form fields that take JSON (rule values, org id lists) read them.
  fields: z
    .record(z.string(), z.unknown())
    .default({})
    .transform((fields) =>
      Object.fromEntries(
        Object.entries(fields).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)])
      )
    ),
});

/** Passes an admin action to the flag rules plugin. */
async function handleAction({ request }: ActionFunctionArgs) {
  const user = await requireAdminApiRequest(request, { capability: "PLATFORM_CONFIG" });
  const body = ActionSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json({ error: body.error.flatten() }, { status: 400 });

  const controller = await getFeatureFlagRulesController();
  if (!controller) return json({ error: "No flag rules plugin is loaded" }, { status: 404 });

  const result = await controller.handleAdminAction({ adminUserId: user.id, ...body.data });
  return json(result, { status: result.ok ? 200 : 400 });
}

export const action = withAdminApi(handleAction);
