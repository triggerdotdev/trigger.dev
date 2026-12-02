import type { Prisma } from "@trigger.dev/database";

export const LIST_ENVIRONMENTS_AUTH = { action: "read", subject: "environments" } as const;

export const listedEnvironmentsWhere = (
  projectId: string,
  userId: string
): Prisma.RuntimeEnvironmentWhereInput => ({
  projectId,
  archivedAt: null,
  parentEnvironmentId: null,
  OR: [
    { type: { in: ["STAGING", "PRODUCTION", "PREVIEW"] } },
    { type: "DEVELOPMENT", orgMember: { userId } },
  ],
});
