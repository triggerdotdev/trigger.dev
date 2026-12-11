import { z } from "zod";
import { prisma } from "~/db.server";
import { logger } from "~/services/logger.server";
import { AdminProjectAllowedRegionsService } from "~/v3/services/adminProjectAllowedRegions.server";
import { ServiceValidationError } from "~/v3/services/common.server";
import { ALLOWED_REGIONS_INTENT } from "./AllowedRegionsSection";

const ExpectedAllowedRegionsSchema = z
  .string()
  .transform((value, ctx) => {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      ctx.addIssue({ code: "custom", message: "Invalid expected regions" });
      return z.NEVER;
    }
  })
  .pipe(z.array(z.string()));

const ChangeAllowedRegionsSchema = z.object({
  intent: z.literal(ALLOWED_REGIONS_INTENT),
  projectId: z.string().min(1),
  operation: z.enum(["add", "remove", "reset"]),
  expectedAllowedRegions: ExpectedAllowedRegionsSchema,
  confirmProjectName: z.string().default(""),
  regions: z
    .string()
    .default("")
    .transform((value) =>
      value
        .split(",")
        .map((region) => region.trim())
        .filter((region) => region.length > 0)
    ),
});

export type AllowedRegionsActionResult =
  | { ok: true }
  | { ok: false; errors: Record<string, string[] | undefined> };

export async function loadAllowedRegionsProjects(orgId: string) {
  const projects = await prisma.project.findMany({
    where: { organizationId: orgId, deletedAt: null },
    select: {
      id: true,
      name: true,
      slug: true,
      allowedWorkerQueues: true,
      defaultWorkerGroup: { select: { masterQueue: true } },
    },
    orderBy: { name: "asc" },
  });

  const needsGlobalDefault = projects.some((project) => !project.defaultWorkerGroup);
  const globalDefaultMasterQueue = needsGlobalDefault
    ? await new AdminProjectAllowedRegionsService().globalDefaultMasterQueue()
    : undefined;

  return projects.map((project) => ({
    id: project.id,
    name: project.name,
    slug: project.slug,
    allowedRegions: project.allowedWorkerQueues,
    defaultRegion: project.defaultWorkerGroup?.masterQueue ?? globalDefaultMasterQueue ?? null,
  }));
}

export async function handleAllowedRegionsAction(
  formData: FormData,
  orgId: string,
  adminUserId: string
): Promise<AllowedRegionsActionResult> {
  const submission = ChangeAllowedRegionsSchema.safeParse(Object.fromEntries(formData));
  if (!submission.success) {
    return { ok: false, errors: submission.error.flatten().fieldErrors };
  }

  const { projectId, operation, regions, expectedAllowedRegions, confirmProjectName } =
    submission.data;

  const project = await prisma.project.findFirst({
    where: { id: projectId, organizationId: orgId },
    select: { id: true, name: true },
  });
  if (!project) {
    throw new Response(null, { status: 404 });
  }

  const service = new AdminProjectAllowedRegionsService();

  try {
    const result =
      operation === "add"
        ? await service.add({ projectId, regions, expectedAllowedRegions })
        : operation === "remove"
          ? await service.remove({ projectId, regions, expectedAllowedRegions })
          : await service.reset({
              projectId,
              expectedAllowedRegions,
              confirm: confirmProjectName === project.name,
            });

    logger.info("admin.backOffice.allowedRegions", {
      adminUserId,
      orgId,
      projectId,
      operation,
      previous: result.previous,
      current: result.current,
      seededFrom: result.seededFrom,
    });
  } catch (error) {
    if (error instanceof ServiceValidationError) {
      return { ok: false, errors: { operation: [error.message] } };
    }
    throw error;
  }

  return { ok: true };
}
