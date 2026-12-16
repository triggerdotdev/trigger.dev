import type { OAuthClient } from "@trigger.dev/database";
import { $replica, prisma } from "~/db.server";
import { env } from "~/env.server";
import { getCsrfToken, verifyCsrfToken } from "~/services/csrf.server";
import { escapeName } from "~/mcp/tools/format/previewEscape";
import { requireRecentMfa } from "~/services/mfa/mfaPolicy.server";
import { AUTHORIZATION_CODE_TTL_MS } from "~/services/personalAccessToken.server";
import { remoteMcpOpen, userHasRemoteMcp } from "~/v3/canUseRemoteMcp.server";
import {
  authorizationRedirectUrl,
  buildOAuthRedirect,
  findOAuthCode,
  oauthCodeKey,
} from "./authorize.server";
import { isAllowedRedirectUri } from "./clients.server";

type ClientIdentity = {
  primary: string;
  unverified: boolean;
  selfReported?: string;
};

type ClientRow = Pick<OAuthClient, "kind" | "clientId" | "displayName" | "selfReportedName">;

function hostOf(value: string) {
  try {
    return new URL(value).host;
  } catch {
    return value;
  }
}

function originOf(value: string) {
  try {
    const url = new URL(value);
    return `${url.protocol}//${url.host}`;
  } catch {
    return value;
  }
}

/** Identity comes only from the OAuthClient row, never from the request. */
function describeOAuthClient(client: ClientRow, redirectUri?: string): ClientIdentity {
  const { primary, unverified, selfReported } = rawOAuthClientIdentity(client, redirectUri);
  return {
    primary: escapeName(primary),
    unverified,
    selfReported: selfReported === undefined ? undefined : escapeName(selfReported),
  };
}

function rawOAuthClientIdentity(client: ClientRow, redirectUri?: string): ClientIdentity {
  switch (client.kind) {
    case "PREREGISTERED":
      return { primary: client.displayName ?? client.clientId, unverified: false };
    case "CIMD":
      return {
        primary: hostOf(client.clientId),
        unverified: false,
        selfReported: client.selfReportedName ?? undefined,
      };
    default:
      return {
        primary: redirectUri
          ? `Unverified application (${originOf(redirectUri)})`
          : "Unverified application",
        unverified: true,
        selfReported: client.selfReportedName ?? undefined,
      };
  }
}

export async function describeOAuthClientName(clientId: string): Promise<string> {
  const row = await $replica.oAuthClient.findFirst({
    where: { clientId },
    select: {
      kind: true,
      clientId: true,
      displayName: true,
      selfReportedName: true,
    },
  });
  return row ? oauthClientName(row) : hostOf(clientId);
}

function oauthClientName(row: ClientRow): string {
  const { primary, selfReported, unverified } = describeOAuthClient(row);
  if (!selfReported) return primary;
  if (!unverified) return `${selfReported} (${primary})`;
  return `"${selfReported}" (unverified)`;
}

const SCOPE_LABEL_OVERRIDES: Record<string, string> = {
  "manage:project": "Manage project settings, and rename and delete projects",
  "read:batch": "Read batches",
  "read:envvars": "Read environment variable names",
  "read:query": "Run read-only queries",
  "trigger:tasks": "Trigger tasks",
  "update:prompts": "Update prompts",
  "write:alerts": "Create, change, stop, resolve, group and delete alerts",
  "write:batch": "Manage batches",
  "write:branches": "Manage preview branches",
  "write:deployments": "Manage deployments",
  "write:errors": "Resolve and ignore errors",
  "write:projects": "Create projects",
  "write:query": "Run queries",
  "write:runs": "Cancel and replay runs",
  "write:sessions":
    "Send to and end agent sessions, change their tags and metadata, and delete your playground conversations",
  "write:tasks": "Manage tasks",
  "write:waitpoints": "Complete waitpoints",
  "write:webhooks": "Manage webhooks",
};

export function describeScopes(scopes: string[]): string[] {
  if (scopes.length === 0) return ["Default access for this application"];
  return scopes.map((scope) => {
    if (Object.hasOwn(SCOPE_LABEL_OVERRIDES, scope)) return SCOPE_LABEL_OVERRIDES[scope];
    const [verb, resource] = scope.split(":");
    return verb === "read" && resource ? `Read ${resource}` : scope;
  });
}

/** Scopes that run or steer tasks, kept apart from settings changes on the consent screen. */
const RUN_SCOPES = new Set([
  "trigger:tasks",
  "write:runs",
  "write:batch",
  "write:sessions",
  "write:waitpoints",
]);

export type ScopeGroups = { view: string[]; run: string[]; manage: string[] };

/** Splits scopes into what a client can see, run and manage, for the consent screen. */
export function groupScopes(scopes: string[]): ScopeGroups {
  const label = (keep: (scope: string) => boolean) => {
    const picked = scopes.filter(keep);
    return picked.length ? describeScopes(picked) : [];
  };
  const isRead = (scope: string) => scope.startsWith("read:");
  return {
    view: label(isRead),
    run: label((scope) => RUN_SCOPES.has(scope)),
    manage: label((scope) => !isRead(scope) && !RUN_SCOPES.has(scope)),
  };
}

/** The authorize request that makes a fresh code for whoever signs in next. */
function buildReauthorizePath(
  row: {
    redirectUri: string;
    codeChallenge: string | null;
    scope: string[];
    resource: string | null;
    oauthClient: { clientId: string };
  },
  state: string | null
) {
  const params = new URLSearchParams({
    client_id: row.oauthClient.clientId,
    redirect_uri: row.redirectUri,
    response_type: "code",
  });
  if (row.codeChallenge) {
    params.set("code_challenge", row.codeChallenge);
    params.set("code_challenge_method", "S256");
  }
  params.set("scope", row.scope.join(" "));
  if (row.resource) params.set("resource", row.resource);
  if (state !== null) params.set("state", state);
  return `/oauth/authorize?${params}`;
}

/** Keeps the loader's Set-Cookie, which a route `headers` export would otherwise drop. */
export function consentDocumentHeaders(loaderHeaders: Headers) {
  const headers = new Headers({
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
  });
  const setCookie = loaderHeaders.get("Set-Cookie");
  if (setCookie) headers.set("Set-Cookie", setCookie);
  return headers;
}

function startedBy(row: { requestedByUserId: string | null }, userId: string) {
  return row.requestedByUserId === userId;
}

function redirectStillAllowed(client: { kind: OAuthClient["kind"] }, redirectUri: string) {
  return client.kind === "PREREGISTERED" || isAllowedRedirectUri(redirectUri);
}

function mintableWhere(code: string, userId: string) {
  return {
    code: oauthCodeKey(code),
    requestedByUserId: userId,
    personalAccessTokenId: null,
    approvedByUserId: null,
    oauthClientId: { not: null },
    createdAt: { gte: new Date(Date.now() - AUTHORIZATION_CODE_TTL_MS) },
  };
}

/** Whether the code still waits for this user's decision. */
function isPending(
  row: {
    createdAt: Date;
    requestedByUserId: string | null;
    approvedByUserId: string | null;
    personalAccessTokenId: string | null;
  },
  userId: string
) {
  const expired = row.createdAt.getTime() < Date.now() - AUTHORIZATION_CODE_TTL_MS;
  return !expired && startedBy(row, userId) && !row.approvedByUserId && !row.personalAccessTokenId;
}

/** Granting env var access needs the same recent MFA as the env var pages. */
export async function requireEnvVarConsentMfa(
  request: Request,
  params: { scope: string[]; userId: string; returnTo?: string }
): Promise<void> {
  if (!params.scope.includes("read:envvars")) return;
  await requireRecentMfa(request, {
    userId: params.userId,
    action: "environmentVariables",
    returnTo: params.returnTo,
  });
}

type RemoteMcpAccess = {
  isOpen: () => boolean;
  userHasAccess: (userId: string) => Promise<boolean>;
};

const remoteMcpAccess: RemoteMcpAccess = {
  isOpen: () => remoteMcpOpen(),
  userHasAccess: (userId) => userHasRemoteMcp(userId),
};

async function consentClosed(userId: string, access: RemoteMcpAccess) {
  if (!env.MCP_SERVER_ENABLED || !access.isOpen()) return true;
  return !(await access.userHasAccess(userId));
}

export type OAuthConsentView =
  | { status: "not_oauth" }
  | { status: "invalid" }
  | { status: "impersonating" }
  | {
      status: "consent";
      client: ClientIdentity;
      /** The client's name in the data notice. */
      clientName: string;
      scopes: ScopeGroups;
      requestedScope: string[];
      reauthorizePath: string;
      csrfToken: string;
      setCookie?: string;
    };

/** `not_oauth` means the code belongs to the CLI flow. */
export async function loadOAuthConsent(
  request: Request,
  code: string,
  userId: string,
  isImpersonating = false,
  prismaClient = prisma,
  access = remoteMcpAccess
): Promise<OAuthConsentView> {
  const row = await findOAuthCode(code, prismaClient);

  if (!row || !row.oauthClientId) return { status: "not_oauth" };
  if (await consentClosed(userId, access)) return { status: "invalid" };
  if (isImpersonating) return { status: "impersonating" };

  if (
    !row.oauthClient ||
    !row.redirectUri ||
    !isPending(row, userId) ||
    !redirectStillAllowed(row.oauthClient, row.redirectUri)
  ) {
    return { status: "invalid" };
  }

  const { token, setCookie } = await getCsrfToken(request);
  const client = describeOAuthClient(row.oauthClient, row.redirectUri);
  return {
    status: "consent",
    client,
    // An unverified client with no name reads as "this application" in the notice title.
    clientName:
      client.unverified && !client.selfReported
        ? "this application"
        : oauthClientName(row.oauthClient),
    scopes: groupScopes(row.scope),
    requestedScope: row.scope,
    reauthorizePath: buildReauthorizePath(
      { ...row, redirectUri: row.redirectUri, oauthClient: row.oauthClient },
      new URL(request.url).searchParams.get("state")
    ),
    csrfToken: token,
    setCookie,
  };
}

export type OAuthConsentDecision =
  | { status: "not_oauth" }
  | { status: "invalid" }
  | { status: "csrf" }
  | { status: "impersonating" }
  | { status: "bad_request" }
  | { status: "redirect"; url: string };

export async function decideOAuthConsent(
  request: Request,
  params: {
    code: string;
    userId: string;
    formData: FormData;
    state?: string | null;
    isImpersonating?: boolean;
    /** Runs before a pending code is approved; may throw a redirect, e.g. to MFA. */
    beforeApprove: (grant: { scope: string[] }) => Promise<void>;
  },
  prismaClient = prisma,
  access = remoteMcpAccess
): Promise<OAuthConsentDecision> {
  const row = await findOAuthCode(params.code, prismaClient);
  if (!row || !row.oauthClientId) return { status: "not_oauth" };
  if (await consentClosed(params.userId, access)) return { status: "invalid" };
  if (params.isImpersonating) return { status: "impersonating" };

  if (!(await verifyCsrfToken(request, params.formData.get("csrfToken")))) {
    return { status: "csrf" };
  }
  if (
    !row.oauthClient ||
    !row.redirectUri ||
    !startedBy(row, params.userId) ||
    !redirectStillAllowed(row.oauthClient, row.redirectUri)
  ) {
    return { status: "invalid" };
  }

  const decision = params.formData.get("decision");
  if (decision !== "approve" && decision !== "deny") return { status: "bad_request" };

  const state = params.state ?? null;
  const where = mintableWhere(params.code, params.userId);

  if (decision === "deny") {
    const { count } = await prismaClient.authorizationCode.deleteMany({ where });
    if (count === 0) return { status: "invalid" };
    return {
      status: "redirect",
      url: authorizationRedirectUrl(row.redirectUri, { error: "access_denied" }, state),
    };
  }

  if (!isPending(row, params.userId)) return { status: "invalid" };
  await params.beforeApprove({ scope: row.scope });

  const { count } = await prismaClient.authorizationCode.updateMany({
    where,
    data: { approvedByUserId: params.userId },
  });
  if (count === 0) return { status: "invalid" };

  const url = await buildOAuthRedirect(params.code, state);
  return url ? { status: "redirect", url } : { status: "invalid" };
}
