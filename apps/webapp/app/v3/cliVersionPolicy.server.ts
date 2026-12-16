import type { CliVersionPolicy } from "@trigger.dev/core/v3/schemas";
import * as semver from "semver";
import { logger } from "~/services/logger.server";
import { ROOTLESS_MIN_CLI_VERSION } from "./cliVersion";
import { FEATURE_FLAG, FeatureFlagCatalog, isPlainFlagObject } from "./featureFlags";
import { type FlagOrganization, orgFlags } from "~/v3/featureFlags.server";

export type DeployCliVersionPolicy = {
  minimum: string;
  enforcedFrom: Date;
};

export const UNSUPPORTED_CLI_VERSION_ERROR = "Unsupported trigger.dev version";

export function cliVersionPolicyBody(
  policy: DeployCliVersionPolicy | undefined
): CliVersionPolicy | undefined {
  return policy && { minimum: policy.minimum, enforced_from: policy.enforcedFrom.toISOString() };
}

export type CliVersionVerdict = "ok" | "warn" | "reject" | "unknown";

function parseDate(value: unknown): Date | undefined {
  const parsed = FeatureFlagCatalog[FEATURE_FLAG.deployCliVersionEnforcedFrom].safeParse(value);
  return parsed.success ? new Date(parsed.data) : undefined;
}

export function parseCliVersionPolicy(raw: {
  minimum?: string;
  enforcedFrom?: string;
}): DeployCliVersionPolicy | undefined {
  if (!raw.minimum) return undefined;

  const minimum = semver.valid(raw.minimum);
  if (!minimum) {
    logger.error("Ignoring the CLI version policy: the minimum is not a semver version", {
      minimum: raw.minimum,
    });
    return undefined;
  }

  const enforcedFrom = raw.enforcedFrom ? parseDate(raw.enforcedFrom.trim()) : undefined;
  if (!enforcedFrom) {
    logger.error(
      "Ignoring the CLI version policy: the enforcement date is missing or not an ISO datetime",
      {
        enforcedFrom: raw.enforcedFrom,
      }
    );
    return undefined;
  }

  logger.info("CLI version policy is set", { minimum, enforcedFrom });
  return { minimum, enforcedFrom };
}

export function cliVersionPolicyFor(
  org: FlagOrganization,
  policy: DeployCliVersionPolicy | undefined
): DeployCliVersionPolicy | undefined {
  const flags = orgFlags(org);
  if (!policy || !isPlainFlagObject(flags)) return policy;

  const override = flags[FEATURE_FLAG.deployCliVersionEnforcedFrom];
  if (override === undefined) return policy;

  const orgDate = parseDate(override);
  if (!orgDate) {
    logger.warn("Ignoring an invalid per-org CLI version enforcement date");
    return policy;
  }

  return orgDate > policy.enforcedFrom ? { ...policy, enforcedFrom: orgDate } : policy;
}

export function evaluateCliVersion(
  policy: DeployCliVersionPolicy | undefined,
  version: string | null | undefined,
  createdAt: Date
): CliVersionVerdict {
  if (!policy) return "ok";

  const parsed = version ? semver.parse(version) : null;
  if (!parsed) return "unknown";

  if (parsed.version.startsWith("0.0.0-") || semver.gte(parsed, policy.minimum)) return "ok";

  return createdAt >= policy.enforcedFrom ? "reject" : "warn";
}

export function checkCliVersion({
  policy,
  version,
  createdAt,
  rootless,
  stage,
}: {
  policy: DeployCliVersionPolicy | undefined;
  version: string | null | undefined;
  createdAt: Date;
  rootless: boolean;
  stage: "initialize" | "register_worker";
}): { verdict: CliVersionVerdict; rejection?: string } {
  if (rootless) {
    // Remote builds can start without a CLI version. The worker manifest must supply one.
    const parsed = semver.parse(version);
    if (parsed ? semver.lt(parsed, ROOTLESS_MIN_CLI_VERSION) : stage === "register_worker") {
      return {
        verdict: "reject",
        rejection: `Environments without a root key require trigger.dev v${ROOTLESS_MIN_CLI_VERSION} or later. Run \`npx trigger.dev@latest update\` and deploy again.`,
      };
    }
  }

  const verdict = evaluateCliVersion(policy, version, createdAt);
  if (verdict !== "reject" || !policy || !version) return { verdict };

  return {
    verdict,
    rejection: `trigger.dev v${semver.clean(version) ?? version} is no longer supported for new deploys. Please upgrade to v${policy.minimum} or higher by running \`npx trigger.dev@latest update\`.`,
  };
}

export const DEFAULT_ENVVAR_AVAILABILITY_CLI_VERSION = "4.9.8";

/** Missing and malformed versions, and prereleases below `minimum`, don't count. */
export function cliReadsBuildEnvVars(cliVersion: string | null | undefined, minimum: string) {
  const parsed = cliVersion ? semver.parse(cliVersion) : null;
  return !!parsed && semver.gte(parsed, minimum);
}

export function parseEnvvarAvailabilityCliVersion(raw: string | undefined): string {
  const value = raw?.trim();
  if (!value) return DEFAULT_ENVVAR_AVAILABILITY_CLI_VERSION;

  // A full version only: "4.9" read as 4.9.0 would give build-only keys to CLIs that can't use them.
  const version = semver.valid(value);
  if (version) return version;

  logger.error("Ignoring ENVVAR_AVAILABILITY_CLI_VERSION: it is not a semver version", {
    value: raw,
    using: DEFAULT_ENVVAR_AVAILABILITY_CLI_VERSION,
  });
  return DEFAULT_ENVVAR_AVAILABILITY_CLI_VERSION;
}
