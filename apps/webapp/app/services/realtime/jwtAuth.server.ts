import { extractJWTSub, isPublicJWT } from "@trigger.dev/core/v3/jwt";
import {
  isSourceApiKeyActive,
  isSourceOrganizationAccessTokenActive,
  resolvePublicTokenSubject,
  sourceApiKeyClaim,
  sourcePersonalAccessTokenCheck,
  sourcePersonalAccessTokenClaim,
  verifyPublicJwt,
} from "@trigger.dev/rbac";
import { $replica, prisma } from "~/db.server";
import { authIncludeWithParent, toAuthenticated } from "~/models/runtimeEnvironment.server";
import {
  publicTokenSubjects,
  sourceApiKeys,
  sourceOrganizationAccessTokens,
  sourcePersonalAccessTokens,
} from "~/services/publicTokenSubject.server";
import { recordRootKeyDependency } from "~/services/rootKeyUsage.server";
import type { AuthenticatedEnvironment } from "../apiAuth.server";

type ValidatePublicJwtKeySuccess = {
  ok: true;
  environment: AuthenticatedEnvironment;
  claims: Record<string, unknown>;
  /** Last 4 characters of the root key that verified the token, for attribution. */
  signingKeyLast4?: string;
  /** SHA-256 hex of that key, computed on demand, for attribution. */
  signingKeyHash?: () => string;
};

type ValidatePublicJwtKeyError = {
  ok: false;
  error: string;
};

export type ValidatePublicJwtKeyResult = ValidatePublicJwtKeySuccess | ValidatePublicJwtKeyError;

export async function validatePublicJwtKey(token: string): Promise<ValidatePublicJwtKeyResult> {
  // Get the sub claim from the token
  // Use the sub claim to find the environment
  // Validate the token against the environment's signing secret or root key
  // Once that's done, return the environment and the claims
  const sub = extractJWTSub(token);

  if (!sub) {
    return { ok: false, error: "Invalid Public Access Token, missing subject." };
  }

  const subject = resolvePublicTokenSubject(sub, publicTokenSubjects);

  if (!subject) {
    return { ok: false, error: "Invalid Public Access Token, environment not found." };
  }

  // One read for the environment and the secret that signs for it.
  const row = await $replica.runtimeEnvironment.findFirst({
    where: { id: subject.environmentId },
    include: {
      ...authIncludeWithParent,
      parentEnvironment: { select: { id: true, apiKey: true, publicJwtVerificationKey: true } },
    },
  });

  if (!row || row.project.deletedAt !== null) {
    return { ok: false, error: "Invalid Public Access Token, environment not found." };
  }
  const environment = toAuthenticated(row);

  const signingEnvironment = row.parentEnvironment ?? row;
  const { result, signer } = await verifyPublicJwt(
    token,
    {
      id: signingEnvironment.id,
      apiKey: signingEnvironment.apiKey,
      publicJwtVerificationKey: signingEnvironment.publicJwtVerificationKey,
    },
    $replica
  );

  if (!result.ok) {
    switch (result.code) {
      case "ERR_JWT_EXPIRED": {
        return {
          ok: false,
          error:
            "Public Access Token has expired. See https://trigger.dev/docs/frontend/overview#authentication for more information.",
        };
      }
      case "ERR_JWT_CLAIM_INVALID": {
        return {
          ok: false,
          error: `Public Access Token is invalid: ${result.error}. See https://trigger.dev/docs/frontend/overview#authentication for more information.`,
        };
      }
      default: {
        return {
          ok: false,
          error:
            "Public Access Token is invalid. See https://trigger.dev/docs/frontend/overview#authentication for more information.",
        };
      }
    }
  }

  // A JWT from the PAT/UAT exchange also names its source PAT, and dies with it.
  const sourcePat = sourcePersonalAccessTokenClaim(result.payload, sourcePersonalAccessTokens);
  if (
    (sourcePat &&
      !(sourcePat.id && (await sourcePersonalAccessTokenCheck.isActive($replica, sourcePat.id)))) ||
    // One from an organization access token exchange names that token, and dies with it.
    !(await isSourceOrganizationAccessTokenActive(
      result.payload,
      sourceOrganizationAccessTokens,
      $replica,
      undefined,
      prisma
    ))
  ) {
    return {
      ok: false,
      error:
        "Public Access Token is invalid. See https://trigger.dev/docs/frontend/overview#authentication for more information.",
    };
  }

  // A token minted for a scoped key names it, and dies when the key is revoked or quarantined.
  const sourceKey = sourceApiKeyClaim(result.payload, sourceApiKeys);
  if (sourceKey && !(sourceKey.id && (await isSourceApiKeyActive($replica, sourceKey.id)))) {
    return {
      ok: false,
      error:
        "Public Access Token is invalid. See https://trigger.dev/docs/frontend/overview#authentication for more information.",
    };
  }

  if (signer.last4 !== null) recordRootKeyDependency(environment, "jwt_verified");

  return {
    ok: true,
    environment,
    claims: result.payload,
    signingKeyLast4: signer.last4 ?? undefined,
    signingKeyHash: signer.hash,
  };
}

export { isPublicJWT };
