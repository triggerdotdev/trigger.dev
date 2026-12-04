import { withAdminApi } from "~/services/adminApi.server";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/server-runtime";
import { json } from "@remix-run/server-runtime";
import type { Prisma } from "@trigger.dev/database";
import { z } from "zod";
import { env } from "~/env.server";
import { prisma } from "~/db.server";
import { requireAdminApiRequest } from "~/services/personalAccessToken.server";
import { controlPlaneResolver } from "~/v3/runOpsMigration/controlPlaneResolver.server";
import {
  selectMintBaselineSource,
  stampBooleanFlagGroups,
  stampMintKindFlip,
  StoreFlagChangeRefusedError,
  storeFlagChangeRefusal,
  withoutBooleanFlagStamps,
} from "~/v3/runOpsMigration/mintFlipGrace";
import {
  isPlainFlagObject,
  parseStoredOrgFlags,
  validatePartialFeatureFlags,
} from "~/v3/featureFlags";
import { flags as getGlobalFlags, gracedFlagGraceMs } from "~/v3/featureFlags.server";

const ParamsSchema = z.object({
  organizationId: z.string(),
});

async function handleLoader({ request, params }: LoaderFunctionArgs) {
  await requireAdminApiRequest(request);

  const { organizationId } = ParamsSchema.parse(params);

  const organization = await prisma.organization.findFirst({
    where: {
      id: organizationId,
    },
    select: {
      id: true,
      slug: true,
      featureFlags: true,
    },
  });

  if (!organization) {
    return json({ error: "Organization not found" }, { status: 404 });
  }

  const featureFlags = parseStoredOrgFlags(organization.featureFlags).valid;

  return json({
    organizationId: organization.id,
    organizationSlug: organization.slug,
    featureFlags,
  });
}

async function handleAction({ request, params }: ActionFunctionArgs) {
  await requireAdminApiRequest(request);

  const { organizationId } = ParamsSchema.parse(params);

  try {
    const body = await request.json();

    // Validate the input using the partial schema
    const validationResult = validatePartialFeatureFlags(body as Record<string, unknown>);
    if (!validationResult.success) {
      return json(
        {
          error: "Invalid feature flags data",
          details: validationResult.error.issues,
        },
        { status: 400 }
      );
    }

    // Derived grace-stamp fields are computed server-side; never trust them from the body.
    const {
      runOpsMintKindPrev: _ignoredPrev,
      runOpsMintKindFlippedAt: _ignoredFlippedAt,
      ...requestedFlags
    } = withoutBooleanFlagStamps(validationResult.data);

    // Seed the flip baseline from the current GLOBAL mint flags so an org's FIRST per-org override
    // is graced from the currently-effective global kind, not the hardcoded default "cuid".
    const globalFlags = (await getGlobalFlags()) as Record<string, unknown>;

    // Lock the org row for the whole read -> merge -> stamp -> write so a concurrent flag save
    // can't clobber the grace metadata (read-then-write race). PK lookup, one row, held to commit.
    const updatedOrganization = await prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ featureFlags: unknown }[]>`
        SELECT "featureFlags" FROM "Organization" WHERE "id" = ${organizationId} FOR UPDATE`;

      if (rows.length === 0) {
        return null;
      }

      const existingRaw = rows[0].featureFlags as Record<string, unknown> | null;
      // Merge onto the raw object: keys this release doesn't know, or values that no longer
      // validate, belong to the org and must survive an unrelated write.
      const existingData = isPlainFlagObject(existingRaw) ? existingRaw : {};

      // Stamp the flip from the control-plane DB clock so the grace-window cutover is anchored to
      // one authoritative time source, not whichever webapp process handled this request.
      const [{ now: controlPlaneNow }] = await tx.$queryRaw<{ now: Date }[]>`SELECT now() AS now`;

      const mintStamped = stampMintKindFlip(
        selectMintBaselineSource(existingRaw, globalFlags),
        {
          ...existingData,
          ...requestedFlags,
        },
        controlPlaneNow.getTime(),
        env.RUN_OPS_MINT_FLIP_GRACE_MS
      );
      const mergedFlags = stampBooleanFlagGroups(
        existingRaw,
        globalFlags,
        mintStamped,
        controlPlaneNow.getTime(),
        gracedFlagGraceMs,
        { replace: false }
      );
      const refusal = storeFlagChangeRefusal(
        existingRaw,
        mergedFlags,
        globalFlags,
        controlPlaneNow.getTime(),
        gracedFlagGraceMs
      );
      if (refusal) throw refusal;

      return tx.organization.update({
        where: {
          id: organizationId,
        },
        data: {
          featureFlags: mergedFlags as Prisma.InputJsonValue,
        },
        select: {
          id: true,
          slug: true,
          featureFlags: true,
        },
      });
    });

    if (!updatedOrganization) {
      return json({ error: "Organization not found" }, { status: 404 });
    }

    // Org feature flags are embedded in every env of the org; drop all its cached env rows.
    controlPlaneResolver.invalidateOrganization(organizationId);

    return json({
      success: true,
      organizationId: updatedOrganization.id,
      organizationSlug: updatedOrganization.slug,
      featureFlags: parseStoredOrgFlags(updatedOrganization.featureFlags).valid,
    });
  } catch (error) {
    if (error instanceof StoreFlagChangeRefusedError) {
      return json(error.body, { status: 409 });
    }
    return json(
      {
        error: error instanceof Error ? error.message : String(error),
      },
      { status: 400 }
    );
  }
}

export const loader = withAdminApi(handleLoader);
export const action = withAdminApi(handleAction);
