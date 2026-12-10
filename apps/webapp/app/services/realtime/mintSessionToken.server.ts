import { signPublicJwt, type PublicJwtEnvironment } from "~/services/publicJwtSigning.server";
import { publicTokenSubject } from "~/services/publicTokenSubject.server";
import {
  inheritedSourceTokenClaim,
  type RequestSource,
} from "~/services/publicAccessTokenResponse.server";

type Environment = PublicJwtEnvironment;

export type MintSessionTokenOptions = {
  /** Token expiration. Defaults to "1h". */
  expirationTime?: string;
  /** The minting request; a source PAT or organization access token on it is inherited. */
  source?: RequestSource;
  /** The sealed scoped key the request came from, so the token ends with that key. */
  sourceApiKey?: string;
};

/**
 * Mint a session-scoped public access token (JWT) covering both `.in`
 * append and `.out` subscribe for a session's realtime channels.
 *
 * Returned by `POST /api/v1/sessions` so the browser holds a single
 * long-lived token that survives across runs (sessions outlive any
 * single run). Includes both read and write scopes since the transport
 * needs both: read for SSE subscribe on `.out`, write for `.in` appends
 * (`stop`, follow-up messages, action chunks).
 */
export async function mintSessionToken(
  environment: Environment,
  sessionAddressingKey: string,
  options: MintSessionTokenOptions = {}
): Promise<string> {
  const scopes = [
    `read:sessions:${sessionAddressingKey}`,
    `write:sessions:${sessionAddressingKey}`,
  ];

  return signPublicJwt(
    environment,
    {
      payload: {
        sub: publicTokenSubject(environment.id),
        pub: true,
        scopes,
        ...inheritedSourceTokenClaim(options.source),
        ...(options.sourceApiKey ? { key: options.sourceApiKey } : {}),
      },
      expirationTime: options.expirationTime ?? "1h",
    },
    options.source
  );
}
