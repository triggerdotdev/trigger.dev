import { decodeProtectedHeader, jwtVerify } from "jose";
import { z } from "zod";
import { verifyRs256Jwt, type PublicJwks } from "./crypto";
import { RUN_TOKEN_AUDIENCE, RUN_TOKEN_TYPE, RUN_TOKEN_USE } from "./runTokenClaims";

const RunTokenPayload = z.object({
  // jose accepts an audience array that merely contains ours; run tokens must name only us.
  aud: z.literal(RUN_TOKEN_AUDIENCE),
  token_use: z.literal(RUN_TOKEN_USE),
  org_id: z.string(),
  project_id: z.string(),
  environment_id: z.string(),
  run_id: z.string(),
  attempt: z.number().int(),
  exp: z.number().int().positive(),
  scopes: z.array(z.string()),
});

export type RunTokenClaims = Omit<z.infer<typeof RunTokenPayload>, "aud" | "exp">;

/** Routing hint from the unverified header. Never use it for authorization. */
export function isRunTokenFormat(token: string): boolean {
  try {
    return decodeProtectedHeader(token).typ === RUN_TOKEN_TYPE;
  } catch {
    return false;
  }
}

/**
 * Returns the claims of a valid run token, or undefined for anything else. `jwks` must be the
 * internal run key set: external OIDC keys must never be trusted here.
 */
export async function verifyRunTokenWithExpiry({
  token,
  issuer,
  now,
  ...keys
}: {
  token: string;
  issuer: string;
  now?: Date;
} & ({ jwks: PublicJwks } | { devSigningKey: Uint8Array })): Promise<
  (RunTokenClaims & { exp: number }) | undefined
> {
  try {
    const options = { issuer, audience: RUN_TOKEN_AUDIENCE, typ: RUN_TOKEN_TYPE };
    const { payload } = await ("jwks" in keys
      ? verifyRs256Jwt({ token, jwks: keys.jwks, ...options, now })
      : jwtVerify(token, keys.devSigningKey, {
          ...options,
          algorithms: ["HS256"],
          currentDate: now,
        }));
    const parsed = RunTokenPayload.safeParse(payload);
    if (!parsed.success) return undefined;

    const { aud: _aud, ...claims } = parsed.data;
    return claims;
  } catch {
    return undefined;
  }
}

export async function verifyRunToken(
  options: Parameters<typeof verifyRunTokenWithExpiry>[0]
): Promise<RunTokenClaims | undefined> {
  const verified = await verifyRunTokenWithExpiry(options);
  if (!verified) return undefined;
  const { exp: _exp, ...claims } = verified;
  return claims;
}
