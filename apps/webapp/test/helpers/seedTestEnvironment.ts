import type { PrismaClient } from "@trigger.dev/database";
import { randomBytes } from "crypto";

function randomHex(len = 12): string {
  return randomBytes(Math.ceil(len / 2))
    .toString("hex")
    .slice(0, len);
}

export async function seedTestEnvironment(
  prisma: PrismaClient,
  options: { type?: "DEVELOPMENT" | "PRODUCTION" } = {}
) {
  const type = options.type ?? "DEVELOPMENT";
  const stage = type === "PRODUCTION" ? "prod" : "dev";
  const suffix = randomHex(8);
  const apiKey = `tr_${stage}_${randomHex(24)}`;
  const pkApiKey = `pk_${stage}_${randomHex(24)}`;

  const organization = await prisma.organization.create({
    data: {
      title: `e2e-test-org-${suffix}`,
      slug: `e2e-org-${suffix}`,
      isActivated: true,
    },
  });

  const project = await prisma.project.create({
    data: {
      name: `e2e-test-project-${suffix}`,
      slug: `e2e-proj-${suffix}`,
      externalRef: `proj_${suffix}`,
      organizationId: organization.id,
      engine: "V2",
    },
  });

  const environment = await prisma.runtimeEnvironment.create({
    data: {
      slug: stage,
      type,
      apiKey,
      pkApiKey,
      shortcode: suffix.slice(0, 4),
      projectId: project.id,
      organizationId: organization.id,
    },
  });

  return { organization, project, environment, apiKey };
}
