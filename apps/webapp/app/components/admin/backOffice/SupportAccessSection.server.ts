import { z } from "zod";
import { logger } from "~/services/logger.server";
import { SupportAccessService } from "~/services/supportAccess.server";
import { SUPPORT_ACCESS_INTENT } from "./SupportAccessSection";

const SetDisallowedSchema = z.object({
  intent: z.literal(SUPPORT_ACCESS_INTENT),
  disallowed: z.enum(["true", "false"]).transform((value) => value === "true"),
});

export type SupportAccessActionResult =
  | { ok: true }
  | { ok: false; errors: Record<string, string[] | undefined> };

export async function handleSupportAccessAction(
  formData: FormData,
  orgId: string,
  adminUserId: string
): Promise<SupportAccessActionResult> {
  const submission = SetDisallowedSchema.safeParse(Object.fromEntries(formData));
  if (!submission.success) {
    return { ok: false, errors: submission.error.flatten().fieldErrors };
  }

  const result = await new SupportAccessService().setDisallowed({
    organizationId: orgId,
    disallowed: submission.data.disallowed,
    updatedById: adminUserId,
  });
  if (result.isErr()) {
    return { ok: false, errors: { disallowed: ["Couldn't save Support Access."] } };
  }

  logger.info("admin.backOffice.supportAccessDisallowed", {
    adminUserId,
    orgId,
    disallowed: submission.data.disallowed,
  });

  return { ok: true };
}
