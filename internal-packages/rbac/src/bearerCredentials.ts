import { DEV_WORKER_SESSION_PRESET, isAdditionalApiKey } from "@trigger.dev/core/v3/apiKeys";
import { extractJWTSub, isPublicJWT, validateJWT } from "@trigger.dev/core/v3/jwt";
import { isDefaultDevBranch, sanitizeBranchName } from "@trigger.dev/core/v3/utils/gitBranch";
import type { Prisma, PrismaClient } from "@trigger.dev/database";
import {
  buildQuarantinedAbility,
  quarantinedApiKeySubject,
  scopesGrantFullAccess,
  type AuthenticatedEnvironment,
  type BearerAuthOptions,
  type BearerAuthResult,
} from "@trigger.dev/plugins";
import { createHash } from "node:crypto";
import { buildJwtAbility, permissiveAbility } from "./ability.js";
import { clientIpFromHeaders, isIpAllowed } from "./ipAllowlist.js";
import {
  sourcePersonalAccessTokenCheck,
  sourcePersonalAccessTokenClaim,
} from "./personalAccessTokenExpiry.js";
import {
  isSourceOrganizationAccessTokenActive,
  sourceOrganizationAccessTokenClaim,
} from "./organizationAccessTokenSource.js";
import {
  resolvePublicTokenSubject,
  type PublicTokenSubjectCodec,
  type SealedIdCodec,
} from "./publicTokenSubject.js";
import { isSourceApiKeyActive, sourceApiKeyClaim } from "./sourceApiKey.js";
import { recordingApiKeyAbility, type ApiKeyScopeRecorder } from "./scopeUsage.js";

export type BearerCredentialClients = {
  // Used for the `lastUsedAt` telemetry write; reads go to the replica.
  primary: PrismaClient;
  replica: PrismaClient;
};

export type BearerCredentialKind =
  | "root_api_key"
  | "additional_api_key"
  | "public_jwt"
  | "legacy_public_key"
  | "run_token"
  | "unknown";

export type BearerLookupPath =
  | "plugin"
  | "root_current"
  | "root_rotated"
  | "additional"
  | "jwt_current"
  | "jwt_rotated"
  | "jwt_legacy_subject"
  | "legacy_public"
  | "run_token"
  | "ip_not_allowed"
  | "not_found";

export type BearerResolution = {
  // Telemetry: bounded values only.
  credentialKind: BearerCredentialKind;
  lookupPath: BearerLookupPath;
  // Attribution for a verified public JWT: the environment whose root key signed it (a branch's
  // parent) and the last 4 characters of the key that verified it, which may be a rotated key
  // still in its grace window. Never the key itself: `hash()` returns its SHA-256 hex on demand,
  // so callers that don't need it pay nothing.
  jwtSigningKey?: { environmentId: string; last4: string; hash(): string };
  // Who issued a resolved additional key: `SYSTEM` for keys the platform mints for itself, such as
  // a build's deploy key; `USER` for keys a member created.
  apiKeyIssuedBy?: "USER" | "SYSTEM";
  devWorkerSessionExpiresAt?: Date;
};

export type BearerCredentialResult = BearerAuthResult & {
  resolution: BearerResolution;
};

// In the future if we remove the root env.apiKey for a dedicated JWT signing
// key, this is the only function that needs to change to resolve that
export function resolveJwtSigningKey(env: {
  apiKey: string;
  parentEnvironment?: { apiKey: string } | null;
}): string {
  return env.parentEnvironment?.apiKey ?? env.apiKey;
}

/**
 * Resolves an incoming bearer token into a `BearerAuthResult`: a public JWT, a
 * root environment API key, a grace-window rotated key, or an _sk_ additional key
 *
 * This is deliberately NOT part of the "no-plugin fallback". Additional API
 * keys are owned by the host, not by the optional RBAC plugin, so this
 * resolution is always-on and is composed by *both* the fallback controller
 * and the plugin-backed controller (which delegates host-owned keys here).
 *
 * Public JWTs carry inline scopes, which are compiled into an ability here.
 * Additional API-key credentials carry DB-persisted effective scopes, which
 * are compiled into their final ability here without a plugin policy lookup.
 */
export type BearerCredentialResolverOptions = {
  publicTokenSubjects?: PublicTokenSubjectCodec;
  sourcePersonalAccessTokens?: SealedIdCodec;
  sourceApiKeys?: SealedIdCodec;
  sourceOrganizationAccessTokens?: SealedIdCodec;
};

export class BearerCredentialResolver {
  private readonly prisma: PrismaClient;
  private readonly replica: PrismaClient;
  private readonly publicTokenSubjects?: PublicTokenSubjectCodec;
  private readonly sourcePersonalAccessTokens?: SealedIdCodec;
  private readonly sourceApiKeys?: SealedIdCodec;
  private readonly sourceOrganizationAccessTokens?: SealedIdCodec;

  constructor(clients: BearerCredentialClients, options?: BearerCredentialResolverOptions) {
    this.prisma = clients.primary;
    this.replica = clients.replica;
    this.publicTokenSubjects = options?.publicTokenSubjects;
    this.sourcePersonalAccessTokens = options?.sourcePersonalAccessTokens;
    this.sourceApiKeys = options?.sourceApiKeys;
    this.sourceOrganizationAccessTokens = options?.sourceOrganizationAccessTokens;
  }

  async authenticate(
    request: Request,
    options?: BearerAuthOptions,
    recordScopeUse?: ApiKeyScopeRecorder
  ): Promise<BearerCredentialResult> {
    // Deprecated public API keys (`pk_*` minted long before public JWTs
    // landed) are intentionally NOT handled here. That token format hasn't
    // been issued for years; any `pk_*` bearer on an apiBuilder route returns
    // 401. Public access goes through the JWT path (`isPublicJWT`) instead.
    const rawToken = request.headers
      .get("Authorization")
      ?.replace(/^Bearer /, "")
      .trim();
    if (!rawToken) {
      return {
        ok: false,
        status: 401,
        error: "Invalid or Missing API key",
        resolution: { credentialKind: "unknown", lookupPath: "not_found" },
      };
    }

    if (options?.allowJWT && isPublicJWT(rawToken)) {
      const sub = extractJWTSub(rawToken);
      const subject = sub ? resolvePublicTokenSubject(sub, this.publicTokenSubjects) : undefined;
      if (!subject) {
        return {
          ok: false,
          status: 401,
          error: "Invalid Public Access Token",
          resolution: { credentialKind: "public_jwt", lookupPath: "not_found" },
        };
      }

      // Match the include shape of the slim AuthenticatedEnvironment so
      // the bridge can use the returned env without a follow-up fetch.
      const env = await this.replica.runtimeEnvironment.findFirst({
        where: { id: subject.environmentId },
        include: {
          project: true,
          organization: true,
          orgMember: {
            select: {
              userId: true,
              user: { select: { id: true, displayName: true, name: true } },
            },
          },
          parentEnvironment: {
            select: { id: true, apiKey: true },
          },
        },
      });
      if (!env || env.project.deletedAt !== null) {
        return {
          ok: false,
          status: 401,
          error: "Invalid Public Access Token",
          resolution: { credentialKind: "public_jwt", lookupPath: "not_found" },
        };
      }

      let lookupPath: BearerLookupPath = subject.legacy ? "jwt_legacy_subject" : "jwt_current";
      let signingKey = resolveJwtSigningKey(env);
      let result = await validateJWT(rawToken, signingKey);

      // Root-key rotation grace window, mirroring the bearer path below: a
      // rotated key keeps authenticating until its `RevokedApiKey` row expires,
      // so tokens *signed* with that key have to keep verifying for just as
      // long. Otherwise rotating a root key silently invalidates every
      // outstanding public access token in the environment.
      //
      // Only retried on a signature mismatch — an expired or malformed token
      // fails for a reason no other signing key can fix, and this runs on every
      // rejected public token.
      if (!result.ok && result.code === "ERR_JWS_SIGNATURE_VERIFICATION_FAILED") {
        // `resolveJwtSigningKey` signs a branch with its parent's key, so the
        // grace-window rows to consult belong to whichever env owns that key.
        const signingEnvironmentId = env.parentEnvironment?.id ?? env.id;
        const revoked = await this.replica.revokedApiKey.findMany({
          where: {
            runtimeEnvironmentId: signingEnvironmentId,
            expiresAt: { gt: new Date() },
            // A quarantined key is known to be leaked, so tokens it signs prove nothing.
            quarantinedAt: null,
          },
          select: { apiKey: true },
        });

        if (revoked.length > 0 && !subject.legacy) lookupPath = "jwt_rotated";

        for (const candidate of revoked) {
          const retried = await validateJWT(rawToken, candidate.apiKey);
          if (retried.ok) {
            result = retried;
            signingKey = candidate.apiKey;
            break;
          }
        }
      }

      if (!result.ok) {
        return {
          ok: false,
          status: 401,
          error: "Public Access Token is invalid",
          resolution: { credentialKind: "public_jwt", lookupPath },
        };
      }

      const scopes = Array.isArray(result.payload.scopes)
        ? (result.payload.scopes as string[])
        : [];
      const realtime = result.payload.realtime as { skipColumns?: string[] } | undefined;
      const oneTimeUse = result.payload.otu === true;
      // A JWT minted from a PAT/UAT exchange stamps `act: { sub: userId }` for
      // attribution. Surface it so write handlers can record the acting user,
      // with the host's signature on it for the host to check. The signature
      // covers the token's claims too, so they're passed through as minted.
      const act = result.payload.act as
        | { sub?: unknown; client?: unknown; sig?: unknown }
        | undefined;
      const actSub = typeof act?.sub === "string" ? act.sub : undefined;
      const actClient = typeof act?.client === "string" ? act.client : undefined;
      const actSig = typeof act?.sig === "string" ? act.sig : undefined;
      const expiresAt = typeof result.payload.exp === "number" ? result.payload.exp : undefined;

      // A JWT from the PAT/UAT exchange also names its source PAT, and dies with it.
      const sourcePat = sourcePersonalAccessTokenClaim(
        result.payload,
        this.sourcePersonalAccessTokens
      );
      if (
        (sourcePat &&
          !(
            sourcePat.id &&
            (await sourcePersonalAccessTokenCheck.isActive(this.replica, sourcePat.id))
          )) ||
        // One from an organization access token exchange names that token, and dies with it.
        !(await isSourceOrganizationAccessTokenActive(
          result.payload,
          this.sourceOrganizationAccessTokens,
          this.replica,
          undefined,
          this.prisma
        ))
      ) {
        return {
          ok: false,
          status: 401,
          error: "Public Access Token is invalid",
          resolution: { credentialKind: "public_jwt", lookupPath },
        };
      }

      // A token minted for a scoped key names it, and dies when the key is revoked or quarantined.
      const sourceKey = sourceApiKeyClaim(result.payload, this.sourceApiKeys);
      if (
        sourceKey &&
        !(sourceKey.id && (await isSourceApiKeyActive(this.replica, sourceKey.id)))
      ) {
        return {
          ok: false,
          status: 401,
          error: "Public Access Token is invalid",
          resolution: { credentialKind: "public_jwt", lookupPath },
        };
      }
      const sourceOat = sourceOrganizationAccessTokenClaim(result.payload);

      return {
        ok: true,
        environment: toAuthenticatedEnvironment(env),
        subject: {
          type: "publicJWT",
          environmentId: env.id,
          organizationId: env.organizationId,
          projectId: env.projectId,
        },
        ability: buildJwtAbility(scopes),
        jwt: {
          realtime,
          oneTimeUse,
          expiresAt,
          scopes,
          ...(sourceOat ? { oat: sourceOat } : {}),
          ...(actSub
            ? {
                act: {
                  sub: actSub,
                  ...(actClient ? { client: actClient } : {}),
                  ...(actSig ? { sig: actSig } : {}),
                  ...(sourcePat ? { pat: sourcePat.sealed } : {}),
                },
              }
            : {}),
        },
        resolution: {
          credentialKind: "public_jwt",
          lookupPath,
          jwtSigningKey: {
            environmentId: env.parentEnvironment?.id ?? env.id,
            last4: signingKey.slice(-4),
            hash: () => createHash("sha256").update(signingKey, "utf8").digest("hex"),
          },
        },
      };
    }

    const branchHeader = request.headers.get("x-trigger-branch");
    const branchName = sanitizeBranchName(branchHeader);

    if (isAdditionalApiKey(rawToken)) {
      return this.resolveAdditionalKey(
        rawToken,
        branchHeader,
        clientIpFromHeaders(request.headers),
        options?.allowPreviewParent,
        recordScopeUse
      );
    }

    return this.resolveRootKey(rawToken, branchName, options?.allowPreviewParent);
  }

  private async resolveRootKey(
    rawToken: string,
    branchName: string | null,
    allowPreviewParent = false
  ): Promise<BearerCredentialResult> {
    const include = environmentInclude(branchName);
    const now = new Date();
    let env = await this.replica.runtimeEnvironment.findFirst({
      where: { apiKey: rawToken },
      include,
    });

    let lookupPath: BearerLookupPath = "root_current";
    // Set when the key is a rotated root key quarantined as leaked: it may only trigger tasks.
    let quarantined: { apiKeyId: string; expiresAt: Date } | undefined;

    // Recently rotated root keys keep working until their grace period expires.
    if (!env) {
      const revoked = await this.replica.revokedApiKey.findFirst({
        where: {
          apiKey: rawToken,
          expiresAt: { gt: now },
        },
        include: { runtimeEnvironment: { include } },
      });
      env = revoked?.runtimeEnvironment ?? null;
      lookupPath = env ? "root_rotated" : "not_found";
      if (revoked?.quarantinedAt) {
        quarantined = { apiKeyId: revoked.id, expiresAt: revoked.expiresAt };
      }
    }

    const resolution: BearerResolution = {
      credentialKind: "root_api_key",
      lookupPath,
    };

    if (!env || env.project.deletedAt !== null) {
      return {
        ok: false,
        status: 401,
        error: "Invalid API key",
        resolution: {
          credentialKind: "root_api_key",
          lookupPath: "not_found",
        },
      };
    }

    const [branchError, resolvedEnvironment] = resolveBranch(env, branchName, allowPreviewParent);
    if (branchError !== null) {
      return {
        ok: false,
        status: 401,
        error: branchError,
        resolution,
      };
    }

    if (quarantined) {
      return {
        ok: true,
        environment: toAuthenticatedEnvironment(resolvedEnvironment),
        subject: quarantinedApiKeySubject({
          ...quarantined,
          organizationId: resolvedEnvironment.organizationId,
          projectId: resolvedEnvironment.projectId,
        }),
        ability: buildQuarantinedAbility(),
        resolution,
      };
    }

    return {
      ok: true,
      environment: toAuthenticatedEnvironment(resolvedEnvironment),
      subject: {
        type: "user",
        userId: resolvedEnvironment.orgMember?.userId ?? "",
        organizationId: resolvedEnvironment.organizationId,
        projectId: resolvedEnvironment.projectId,
      },
      ability: permissiveAbility,
      resolution,
    };
  }

  private async resolveAdditionalKey(
    rawToken: string,
    branchHeader: string | null,
    clientIp: string | null,
    allowPreviewParent = false,
    recordScopeUse?: ApiKeyScopeRecorder
  ): Promise<BearerCredentialResult> {
    const branchName = sanitizeBranchName(branchHeader);
    const resolution: BearerResolution = {
      credentialKind: "additional_api_key",
      lookupPath: "additional",
    };
    const now = new Date();
    const match = await this.replica.apiKey.findFirst({
      where: {
        keyHash: createHash("sha256").update(rawToken, "utf8").digest("hex"),
        revokedAt: null,
        AND: [
          { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
          // A quarantined key stops working entirely at its deadline.
          { OR: [{ quarantineExpiresAt: null }, { quarantineExpiresAt: { gt: now } }] },
        ],
      },
      select: {
        id: true,
        quarantinedAt: true,
        quarantineExpiresAt: true,
        lastUsedAt: true,
        scopes: true,
        allowedIpRanges: true,
        issuedBy: true,
        presetId: true,
        expiresAt: true,
        runtimeEnvironment: { include: environmentInclude(branchName) },
      },
    });

    if (!match || match.runtimeEnvironment.project.deletedAt !== null) {
      return { ok: false, status: 401, error: "Invalid API key", resolution };
    }

    if (!isIpAllowed(match.allowedIpRanges, clientIp)) {
      // Same response as an unknown key, so whoever holds a leaked key can't tell it is valid.
      return {
        ok: false,
        status: 401,
        error: "Invalid API key",
        resolution: { credentialKind: "additional_api_key", lookupPath: "ip_not_allowed" },
      };
    }

    let resolvedEnvironment: AuthenticatedEnvironment;
    const environment = match.runtimeEnvironment;
    if (match.issuedBy === "SYSTEM" && match.presetId === DEV_WORKER_SESSION_PRESET) {
      const requestedBranch = isDefaultDevBranch(branchName) ? null : branchName;
      if (
        environment.type !== "DEVELOPMENT" ||
        environment.archivedAt ||
        environment.organization.deletedAt ||
        !environment.orgMember ||
        !match.expiresAt ||
        environment.branchName !== requestedBranch ||
        (branchHeader !== null && branchName === null)
      ) {
        return { ok: false, status: 401, error: "Invalid dev session for this branch", resolution };
      }
      resolution.devWorkerSessionExpiresAt = match.expiresAt;
      resolvedEnvironment = {
        ...environment,
        apiKey: environment.parentEnvironment?.apiKey ?? environment.apiKey,
      };
    } else {
      const [branchError, resolved] = resolveBranch(environment, branchName, allowPreviewParent);
      if (branchError !== null) {
        return { ok: false, status: 401, error: branchError, resolution };
      }
      resolvedEnvironment = resolved;
    }

    if (!match.lastUsedAt || match.lastUsedAt < new Date(now.getTime() - 300_000)) {
      try {
        await this.prisma.apiKey.updateMany({
          where: {
            id: match.id,
            revokedAt: null,
            OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
          },
          data: { lastUsedAt: now, lastUsedIp: clientIp },
        });
      } catch {
        // Authentication should not fail because last-used telemetry could not be recorded.
      }
    }

    const keyAbility = recordScopeUse
      ? recordingApiKeyAbility(
          match.scopes,
          {
            organizationId: resolvedEnvironment.organizationId,
            environmentId: resolvedEnvironment.id,
            apiKeyId: match.id,
          },
          recordScopeUse
        )
      : buildJwtAbility(match.scopes);
    const quarantined = match.quarantinedAt !== null;
    const subjectOwner = {
      organizationId: resolvedEnvironment.organizationId,
      projectId: resolvedEnvironment.projectId,
    };

    return {
      ok: true,
      environment: toAuthenticatedEnvironment(resolvedEnvironment),
      subject: quarantined
        ? quarantinedApiKeySubject({
            apiKeyId: match.id,
            // Always set alongside quarantinedAt; if it weren't, end now rather than never.
            expiresAt: match.quarantineExpiresAt ?? now,
            ...subjectOwner,
          })
        : {
            type: "apiKey",
            apiKeyId: match.id,
            restricted: !scopesGrantFullAccess(match.scopes),
            ...subjectOwner,
          },
      ability: quarantined ? buildQuarantinedAbility(keyAbility) : keyAbility,
      resolution: { ...resolution, apiKeyIssuedBy: match.issuedBy },
    };
  }
}

function environmentInclude(branchName: string | null) {
  return {
    project: true,
    organization: true,
    orgMember: {
      select: {
        userId: true,
        user: { select: { id: true, displayName: true, name: true } },
      },
    },
    parentEnvironment: { select: { id: true, apiKey: true } },
    childEnvironments: branchName ? { where: { branchName, archivedAt: null } } : undefined,
  } as const satisfies Prisma.RuntimeEnvironmentInclude;
}

type EnvironmentWithBranches = Prisma.RuntimeEnvironmentGetPayload<{
  include: ReturnType<typeof environmentInclude>;
}>;

type BranchResolution =
  | [error: string, environment: null]
  | [error: null, environment: AuthenticatedEnvironment];

function resolveBranch(
  environment: EnvironmentWithBranches,
  branchName: string | null,
  allowPreviewParent: boolean
): BranchResolution {
  if (environment.type === "PREVIEW" && !branchName && !allowPreviewParent) {
    return ["x-trigger-branch header required for preview env", null];
  }

  if (environment.type === "PREVIEW" || environment.type === "DEVELOPMENT") {
    // The "default" root branch is DEVELOPMENT-only: it maps to the dev root env
    // (which carries no branch), so we skip the pivot there. For PREVIEW,
    // "default" is an ordinary branch name and must still pivot to its child.
    const isDevAndDefault = environment.type === "DEVELOPMENT" && isDefaultDevBranch(branchName);
    if (branchName !== null && !isDevAndDefault) {
      const child = environment.childEnvironments[0];
      if (!child) {
        return ["No matching branch env", null];
      }

      return [
        null,
        {
          ...child,
          apiKey: environment.apiKey,
          orgMember: environment.orgMember,
          organization: environment.organization,
          project: environment.project,
          parentEnvironment: { id: environment.id, apiKey: environment.apiKey },
        },
      ];
    }
  }

  return [null, environment];
}

// Coerce Prisma's Decimal value to a number at the authentication boundary.
function toAuthenticatedEnvironment(
  environment: AuthenticatedEnvironment
): AuthenticatedEnvironment {
  const burst = environment.concurrencyLimitBurstFactor;
  return {
    ...environment,
    concurrencyLimitBurstFactor: typeof burst === "number" ? burst : burst.toNumber(),
  };
}
