import type { RuntimeEnvironmentType } from "@trigger.dev/database";
import { env } from "~/env.server";
import { internalRunSigningService } from "./instance.server";
import {
  RUN_TOKEN_AUDIENCE,
  RUN_TOKEN_TTL_SECONDS,
  RUN_TOKEN_TYPE,
  RUN_TOKEN_USE,
  runTokenScopes,
} from "./runTokenClaims";

export type RunTokenIdentity = {
  organizationId: string;
  projectId: string;
  environmentId: string;
  environmentType: RuntimeEnvironmentType;
  runFriendlyId: string;
  attemptNumber: number;
  taskIdentifier: string;
  deploymentFriendlyId?: string;
  /** Defaults to the standard admin scopes. */
  scopes?: string[];
};

export function mintRunToken(identity: RunTokenIdentity): Promise<string> {
  return internalRunSigningService.signJwt(
    {
      token_use: RUN_TOKEN_USE,
      org_id: identity.organizationId,
      project_id: identity.projectId,
      environment_id: identity.environmentId,
      environment_type: identity.environmentType,
      run_id: identity.runFriendlyId,
      attempt: identity.attemptNumber,
      task_id: identity.taskIdentifier,
      ...(identity.deploymentFriendlyId ? { deployment_id: identity.deploymentFriendlyId } : {}),
      scopes: identity.scopes ?? runTokenScopes(),
    },
    {
      audience: RUN_TOKEN_AUDIENCE,
      subject: `run:${identity.runFriendlyId}`,
      expiresInSeconds: RUN_TOKEN_TTL_SECONDS,
      typ: RUN_TOKEN_TYPE,
    }
  );
}

export function runTokenInjectionEnabled(): boolean {
  return !!env.RUN_TOKEN_ISSUER_URL;
}
