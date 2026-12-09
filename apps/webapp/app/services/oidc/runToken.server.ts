import type { RuntimeEnvironmentType } from "@trigger.dev/database";
import { SignJWT } from "jose";
import { createHmac } from "node:crypto";
import { publicTokenSecret } from "~/services/publicTokenSubject.server";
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

export const DEV_RUN_TOKEN_ISSUER = "urn:trigger:dev-run";

let devKey: Uint8Array | undefined;
export function devRunSigningKey(): Uint8Array {
  return (devKey ??= createHmac("sha256", publicTokenSecret())
    .update(DEV_RUN_TOKEN_ISSUER)
    .digest());
}

export async function mintRunToken(identity: RunTokenIdentity): Promise<string> {
  const payload = {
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
  };
  const subject = `run:${identity.runFriendlyId}`;

  // Dev works on self-hosted installations without provisioning an OIDC signing key.
  if (!runTokenInjectionEnabled() && identity.environmentType === "DEVELOPMENT") {
    return new SignJWT(payload)
      .setProtectedHeader({ alg: "HS256", typ: RUN_TOKEN_TYPE })
      .setIssuer(DEV_RUN_TOKEN_ISSUER)
      .setAudience(RUN_TOKEN_AUDIENCE)
      .setSubject(subject)
      .setIssuedAt()
      .setExpirationTime(Math.floor(Date.now() / 1000) + RUN_TOKEN_TTL_SECONDS)
      .sign(devRunSigningKey());
  }

  return internalRunSigningService.signJwt(payload, {
    audience: RUN_TOKEN_AUDIENCE,
    subject,
    expiresInSeconds: RUN_TOKEN_TTL_SECONDS,
    typ: RUN_TOKEN_TYPE,
  });
}

export function runTokenInjectionEnabled(): boolean {
  return !!env.RUN_TOKEN_ISSUER_URL;
}
