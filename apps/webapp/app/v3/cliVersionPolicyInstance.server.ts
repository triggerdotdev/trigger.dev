import { env } from "~/env.server";
import {
  cliVersionPolicyFor,
  parseCliVersionPolicy,
  parseEnvvarAvailabilityCliVersion,
} from "./cliVersionPolicy.server";

const globalPolicy = parseCliVersionPolicy({
  minimum: env.DEPLOY_MIN_CLI_VERSION,
  enforcedFrom: env.DEPLOY_MIN_CLI_VERSION_ENFORCED_FROM,
});

export function deployCliVersionPolicy(org: { featureFlags: unknown }) {
  return cliVersionPolicyFor(org, globalPolicy);
}

export const envvarAvailabilityCliVersion = parseEnvvarAvailabilityCliVersion(
  env.ENVVAR_AVAILABILITY_CLI_VERSION
);
