import {
  createPublicTokenSubjectCodec,
  createSourceApiKeyCodec,
  createSourceOrganizationAccessTokenCodec,
  createSourcePersonalAccessTokenCodec,
  type PublicTokenSubjectCodec,
  type SealedIdCodec,
} from "@trigger.dev/rbac";
import { env } from "~/env.server";

/**
 * The secret public token claims are sealed and signed with: the subject, the source PAT and the
 * acting user's signature each derive their own key from it.
 */
export function publicTokenSecret(): string {
  return env.PUBLIC_TOKEN_SUBJECT_SECRET ?? env.ENCRYPTION_KEY;
}

let codec: PublicTokenSubjectCodec | undefined;

function getCodec(): PublicTokenSubjectCodec {
  codec ??= createPublicTokenSubjectCodec(publicTokenSecret());
  return codec;
}

export const publicTokenSubjects: PublicTokenSubjectCodec = {
  encode: (environmentId) => getCodec().encode(environmentId),
  decode: (subject) => getCodec().decode(subject),
};

let sourcePersonalAccessTokenCodec: SealedIdCodec | undefined;

function getSourcePersonalAccessTokenCodec(): SealedIdCodec {
  sourcePersonalAccessTokenCodec ??= createSourcePersonalAccessTokenCodec(publicTokenSecret());
  return sourcePersonalAccessTokenCodec;
}

/** Seals and opens the source PAT id (`act.pat`) in public tokens. */
export const sourcePersonalAccessTokens: SealedIdCodec = {
  encode: (tokenId) => getSourcePersonalAccessTokenCodec().encode(tokenId),
  decode: (sealed) => getSourcePersonalAccessTokenCodec().decode(sealed),
};

let sourceApiKeyCodec: SealedIdCodec | undefined;

/** Seals and opens the scoped API key (`key`) in public tokens minted for an `sk_` key. */
export const sourceApiKeys: SealedIdCodec = {
  encode: (apiKeyId) =>
    (sourceApiKeyCodec ??= createSourceApiKeyCodec(publicTokenSecret())).encode(apiKeyId),
  decode: (sealed) =>
    (sourceApiKeyCodec ??= createSourceApiKeyCodec(publicTokenSecret())).decode(sealed),
};

let sourceOrganizationAccessTokenCodec: SealedIdCodec | undefined;

/** Seals and opens the source organization access token id (`act.oat`) in public tokens. */
export const sourceOrganizationAccessTokens: SealedIdCodec = {
  encode: (tokenId) => {
    sourceOrganizationAccessTokenCodec ??=
      createSourceOrganizationAccessTokenCodec(publicTokenSecret());
    return sourceOrganizationAccessTokenCodec.encode(tokenId);
  },
  decode: (sealed) => {
    sourceOrganizationAccessTokenCodec ??=
      createSourceOrganizationAccessTokenCodec(publicTokenSecret());
    return sourceOrganizationAccessTokenCodec.decode(sealed);
  },
};

export function publicTokenSubject(environmentId: string): string {
  return env.PUBLIC_TOKEN_SEALED_SUBJECT_ENABLED
    ? publicTokenSubjects.encode(environmentId)
    : environmentId;
}
