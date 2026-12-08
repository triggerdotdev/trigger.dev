import { tryCatch } from "@trigger.dev/core/v3";
import { prisma } from "~/db.server";
import { env } from "~/env.server";
import { logger } from "~/services/logger.server";
import { getUnpaidInvoices, isBillingConfigured } from "~/services/platform.v3.server";
import { v3BillingPath } from "~/utils/pathBuilder";
import { unpaidInvoiceConsequence, unpaidInvoiceHeadline } from "~/utils/unpaidInvoices";

// A user in more orgs than this only hears about the first ones; billing is read once per org.
const MAX_ORGS = 20;

type Organization = { id: string; slug: string; title: string };

// `trigger dev` sends a project ref only with --project-ref, so otherwise every org the user is in counts.
async function organizationsFor(userId: string, projectRef?: string): Promise<Organization[]> {
  const select = { id: true, slug: true, title: true };
  if (projectRef) {
    const project = await prisma.project.findFirst({
      where: {
        externalRef: projectRef,
        deletedAt: null,
        organization: { deletedAt: null, members: { some: { userId } } },
      },
      select: { organization: { select } },
    });
    if (project) return [project.organization];
  }

  return prisma.organization.findMany({
    where: { deletedAt: null, members: { some: { userId } } },
    select,
    orderBy: { createdAt: "asc" },
    take: MAX_ORGS,
  });
}

/**
 * The failed-payment warning, in the shape the CLI's platform notification fetch reads. Shown on every
 * `trigger dev` start while an invoice is unpaid, so it has no show count or dismiss. Null on any error.
 */
export async function unpaidInvoiceCliNotification({
  userId,
  projectRef,
}: {
  userId: string;
  projectRef?: string;
}) {
  if (!isBillingConfigured()) return null;

  const [error, organizations] = await tryCatch(organizationsFor(userId, projectRef));
  if (error) {
    logger.error("Could not read orgs for the unpaid invoice notification", { userId, error });
    return null;
  }

  const unpaid = await Promise.all(
    organizations.map(async (organization) => ({
      organization,
      invoices: await getUnpaidInvoices(organization.id),
    }))
  );
  const first = unpaid.find(({ invoices }) => invoices.length > 0);
  if (!first) return null;

  const { organization, invoices } = first;

  return {
    id: `unpaid-invoice:${organization.id}`,
    payload: {
      version: "v1" as const,
      data: {
        type: "error" as const,
        title: `${organization.title}: ${unpaidInvoiceHeadline(invoices)}`,
        description: unpaidInvoiceConsequence(invoices, organization.title),
        actionLabel: "Update payment method",
        actionUrl: new URL(v3BillingPath(organization), env.APP_ORIGIN).href,
      },
    },
    showCount: 1,
    firstSeenAt: new Date().toISOString(),
  };
}
