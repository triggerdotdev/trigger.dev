import { json } from "@remix-run/server-runtime";
import type { RuntimeEnvironmentType } from "@trigger.dev/database";
import type { AuthenticationResult } from "~/services/apiAuth.server";
import { isBuildScopedKey } from "~/services/environmentVariableApiAccess.server";
import type { EnvironmentVariableAvailability } from "./availability";

export function refuseBuildScopedAvailability(
  authentication: AuthenticationResult,
  envType: RuntimeEnvironmentType,
  availability: EnvironmentVariableAvailability | undefined
): Response | undefined {
  if (availability === undefined || !isBuildScopedKey(authentication, envType)) return undefined;
  return json(
    { error: "A key that can only read build variables cannot set where a variable is available." },
    { status: 403 }
  );
}
