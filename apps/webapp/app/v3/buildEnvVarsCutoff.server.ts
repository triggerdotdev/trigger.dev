import type { ApiKeyPresetOptions } from "@trigger.dev/plugins";
import { logger } from "~/services/logger.server";
import { FEATURE_FLAG, FeatureFlagCatalog, isPlainFlagObject } from "./featureFlags";

function parseDate(value: unknown): Date | undefined {
  const parsed = FeatureFlagCatalog[FEATURE_FLAG.deployKeysBuildEnvVarsOnlyFrom].safeParse(value);
  return parsed.success ? new Date(parsed.data) : undefined;
}

export function parseBuildEnvVarsCutoff(raw: string | undefined): Date | undefined {
  if (!raw?.trim()) return undefined;

  const cutoff = parseDate(raw.trim());
  if (!cutoff) {
    logger.error("Ignoring the build variables cutoff: it is not an ISO datetime", { raw });
    return undefined;
  }

  logger.info("Build variables cutoff is set", { cutoff });
  return cutoff;
}

const later = (a: Date, b: Date | undefined) => (b && b > a ? b : a);

// Never before the org's CLI enforcement date, so a CLI the policy still allows can read variables.
export function buildEnvVarsCutoffFor(
  org: { featureFlags: unknown },
  cutoff: Date | undefined,
  cliEnforcedFrom?: Date
): Date | undefined {
  if (!cutoff) return undefined;
  const orgCutoff = later(cutoff, cliEnforcedFrom);
  if (!isPlainFlagObject(org.featureFlags)) return orgCutoff;

  const override = org.featureFlags[FEATURE_FLAG.deployKeysBuildEnvVarsOnlyFrom];
  if (override === undefined) return orgCutoff;

  const orgDate = parseDate(override);
  if (!orgDate) {
    logger.warn("Ignoring an invalid per-org build variables cutoff");
    return orgCutoff;
  }
  return later(orgCutoff, orgDate);
}

export function apiKeyPresetOptionsFor(
  org: { featureFlags: unknown },
  cutoff: Date | undefined,
  { cliEnforcedFrom, now = new Date() }: { cliEnforcedFrom?: Date; now?: Date } = {}
): Required<ApiKeyPresetOptions> {
  const orgCutoff = buildEnvVarsCutoffFor(org, cutoff, cliEnforcedFrom);
  return { deployReadsBuildEnvVarsOnly: orgCutoff !== undefined && now >= orgCutoff };
}
