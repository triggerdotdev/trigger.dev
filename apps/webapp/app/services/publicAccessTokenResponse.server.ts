import { generateJWT } from "@trigger.dev/core/v3";
import type { RbacSubject } from "@trigger.dev/plugins";
import { resolveJwtSigningKey } from "@trigger.dev/rbac";
import { publicTokenSubject, sourceApiKeys } from "~/services/publicTokenSubject.server";

/**
 * The source tokens of the request a public token is minted for: the delegation actor's PAT
 * (`ApiAuthenticationResultSuccess["actor"]`) and the organization access token
 * (`ApiAuthenticationResultSuccess["sourceOat"]`), both sealed.
 */
export type RequestSource = { actor?: { pat?: string }; sourceOat?: string };

/**
 * The `act` claim for a public token minted on behalf of a request. When the request was
 * authenticated by a JWT exchanged from a PAT or an organization access token, the new token names
 * the same (sealed) source token, so it ends with that token like its parent does. Only the source
 * token carries over, not the user: these tokens are often handed to a browser. Otherwise nothing
 * is added.
 */
export function inheritedSourceTokenClaim(source: RequestSource | undefined): {
  act?: { pat: string } | { oat: string };
} {
  if (source?.actor?.pat) return { act: { pat: source.actor.pat } };
  return source?.sourceOat ? { act: { oat: source.sourceOat } } : {};
}

/**
 * The `key` claim for a public token minted for a scoped `sk_` key. Public tokens are signed with
 * the environment's root key, which a leaked `sk_` key doesn't touch, so this is what ends them
 * when the key is revoked or quarantined.
 */
export function sourceApiKeyClaimFor(subject: RbacSubject | undefined): { key?: string } {
  return subject?.type === "apiKey" ? { key: sourceApiKeys.encode(subject.apiKeyId) } : {};
}

export type PublicAccessTokenEnvironment = {
  id: string;
  apiKey: string;
  parentEnvironment?: { apiKey: string } | null;
};

export async function publicAccessTokenResponseHeaders({
  environment,
  scopes,
  expirationTime,
  source,
}: {
  environment: PublicAccessTokenEnvironment;
  scopes: string[];
  expirationTime: string;
  source?: RequestSource;
}): Promise<Record<string, string>> {
  const jwt = await generateJWT({
    secretKey: resolveJwtSigningKey(environment),
    payload: {
      sub: publicTokenSubject(environment.id),
      pub: true,
      scopes,
      ...inheritedSourceTokenClaim(source),
    },
    expirationTime,
  });

  return {
    "x-trigger-jwt-claims": JSON.stringify({ sub: publicTokenSubject(environment.id), pub: true }),
    "x-trigger-jwt": jwt,
  };
}
