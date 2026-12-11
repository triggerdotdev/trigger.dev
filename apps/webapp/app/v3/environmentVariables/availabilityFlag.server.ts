import { env } from "~/env.server";

export function envVarAvailabilityUiEnabled(): boolean {
  return env.ENVVAR_AVAILABILITY_UI_ENABLED;
}
