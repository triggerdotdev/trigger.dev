import { prisma } from "~/db.server";
import { getUserId } from "~/services/session.server";

// Scoped to membership: ability.can is not a tenant floor.
export async function accessPageContext(
  params: { organizationSlug: string },
  request: Request
): Promise<{ organizationId?: string }> {
  const userId = await getUserId(request);
  if (!userId) return {};
  const org = await prisma.organization.findFirst({
    where: { slug: params.organizationSlug, deletedAt: null, members: { some: { userId } } },
    select: { id: true },
  });
  return org ? { organizationId: org.id } : {};
}
