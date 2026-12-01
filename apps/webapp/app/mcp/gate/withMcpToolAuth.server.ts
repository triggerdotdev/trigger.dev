import { UrlElicitationRequiredError } from "@modelcontextprotocol/server";
import { RuntimeEnvironmentType } from "@trigger.dev/database";
import type { RbacResource } from "@trigger.dev/plugins";
import {
  buildJwtAbility,
  CAPLESS_USER_ACTOR_SCOPES,
  type RbacAbility,
  withActionAliases,
} from "@trigger.dev/rbac";
import { logger } from "~/services/logger.server";
import { resolveAndRecheckUserActorClaims } from "~/services/personalAccessToken.server";
import { MCP_SCOPES, mcpResource } from "~/services/oauth/metadata.server";
import { rbac } from "~/services/rbac.server";
import {
  confirmationClient,
  confirmationDigest,
  confirmationPreview,
  confirmationSubject,
  confirmationTokenId,
  describeMcpSubject,
} from "../confirm/confirmation.server";
import type { McpConfirmationStore } from "../confirm/store.server";
import {
  MCP_SESSION_HEADER,
  sanitizeMcpSessionId,
  sessionHandling,
  toolCalledProperties,
  userAgentOf,
} from "../sessionTelemetry";
import { mcpAccessRefusal, type McpAccessDecision } from "./accessRefusal.server";
import { orgCanSkipConfirmation, requiresApproval } from "./approval.server";
import { reportToolCall, type ReportToolCall } from "./reportToolCall.server";
import { fenceUntrusted } from "./fence.server";
import { resolveMcpSubject } from "./resolveSubject.server";
import type {
  McpConfirmSpec,
  McpIdentity,
  McpRequestExtra,
  McpSubject,
  McpToolAuth,
  McpToolContext,
} from "./types";

export type { McpToolContext } from "./types";

export type McpToolResult = {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
};

export type McpGateOptions = {
  confirmations?: () => McpConfirmationStore;
  confirmationErrorMode?: "rpc-error" | "tool-error";
  confirmationMode?: McpConfirmationModeReader;
  accessDecision?: McpAccessDecider;
  report?: ReportToolCall;
};

export type McpAccessDecider = (
  organizationId: string,
  identity: McpIdentity
) => Promise<McpAccessDecision>;

async function accessDecider(options: McpGateOptions): Promise<McpAccessDecider> {
  return (
    options.accessDecision ?? (await import("../confirm/storeInstance.server")).mcpAccessDecision
  );
}

export type McpConfirmationModeReader = (
  organizationId: string,
  tool: string
) => Promise<"ask" | "skip">;

// Loaded on first confirm so importing the gate doesn't parse env.
async function confirmationDefaults(options: McpGateOptions) {
  if (options.confirmations && options.confirmationErrorMode) {
    return {
      store: options.confirmations(),
      mode: options.confirmationErrorMode,
      readMode: options.confirmationMode,
    };
  }
  const instance = await import("../confirm/storeInstance.server");
  return {
    store: (options.confirmations ?? instance.getMcpConfirmationStore)(),
    mode: options.confirmationErrorMode ?? instance.mcpConfirmationErrorMode,
    readMode: options.confirmationMode ?? instance.mcpConfirmationMode,
  };
}

type Outcome =
  | "ok"
  | "denied"
  | "insufficient_scope"
  | "forbidden"
  | "user_denied"
  | "refused"
  | "stale"
  | "error"
  | "pending"
  | "confirmed"
  | "skipped"
  | "blocked";

type Denial = "denied" | "insufficient_scope" | "forbidden";

const DENY_REASONS = { insufficient_scope: "scope", forbidden: "role", denied: "other" } as const;

const staleResults = new WeakSet<McpToolResult>();

export const markStale = (result: McpToolResult): McpToolResult => {
  staleResults.add(result);
  return result;
};

const NO_EXTRA: McpRequestExtra = { signal: new AbortController().signal, requestId: "" };

const errorText = (text: string): McpToolResult => ({
  content: [{ type: "text", text }],
  isError: true,
});

const requiredScopes = (auth: { action: string; subject: string; scope?: string }) => [
  auth.scope ?? `${auth.action}:${auth.subject}`,
];

export function missingScopes(
  auth: McpToolAuth,
  identity: McpIdentity,
  resource?: RbacResource | RbacResource[]
): string[] {
  if ("public" in auth || identity.kind !== "uat") return [];
  const cap = identity.cap ?? CAPLESS_USER_ACTOR_SCOPES;
  const scope = requiredScopes(auth)[0];
  const ability = withActionAliases(buildJwtAbility(cap));
  const allowed = resource
    ? ability.can(auth.action, resource)
    : ability.can(auth.action, { type: auth.subject }) ||
      cap.some((s) => s.startsWith(`${scope}:`));
  return allowed ? [] : [scope];
}

function denialResult(denial: Denial, auth: McpToolAuth): McpToolResult {
  if ("public" in auth || denial === "denied") return errorText("Not authorized");
  if (denial === "insufficient_scope") {
    return errorText(`Insufficient scope: this tool requires ${requiredScopes(auth).join(", ")}`);
  }
  return errorText(
    `Not authorized: your role in this organization does not allow ${auth.action} on ${auth.subject}`
  );
}

function namedPermission(denial: unknown): { action: string; subject: string; id?: string } | null {
  if (typeof denial !== "object" || denial === null) return null;
  const { action, subject, id } = denial as Record<string, unknown>;
  if (typeof action !== "string" || typeof subject !== "string") return null;
  if (!MCP_SCOPES.includes(`${action}:${subject}`)) return null;
  return { action, subject, ...(typeof id === "string" ? { id } : {}) };
}

const failed = (): McpToolResult => ({
  content: [{ type: "text", text: "The tool failed. Try again later." }],
  isError: true,
});

async function authenticate(
  identity: McpIdentity,
  request: Request,
  context: { organizationId?: string; projectId?: string }
): Promise<RbacAbility | null> {
  if (identity.kind === "pat") {
    const result = await rbac.authenticatePat(request, context);
    if (!result.ok) return null;
    const same = result.userId === identity.userId && result.tokenId === identity.tokenId;
    return same ? result.ability : null;
  }

  const audience = mcpResource();
  const result = await rbac.authenticateUserActor(request, context, { audience });
  if (!result.ok) return null;
  const bearer = request.headers
    .get("Authorization")
    ?.replace(/^Bearer /, "")
    .trim();
  const claims =
    bearer && (await resolveAndRecheckUserActorClaims(result.claims, bearer, audience));
  if (!claims) return null;
  const same =
    result.userId === identity.userId &&
    claims.userId === identity.userId &&
    claims.pat === identity.sourceTokenId &&
    claims.organizationId === identity.organizationId &&
    claims.environmentId === identity.environmentId;
  return same ? result.ability : null;
}

function outsideTokenScope(identity: McpIdentity, subject: McpSubject): boolean {
  if (identity.kind !== "uat") return false;
  if (identity.organizationId && identity.organizationId !== subject.organizationId) return true;
  return !!identity.environmentId && identity.environmentId !== subject.environmentId;
}

async function authorizeUser(
  auth: { action: string; subject: string },
  identity: McpIdentity,
  request: Request
): Promise<Denial | null> {
  if (identity.kind === "uat" && (identity.organizationId || identity.environmentId)) {
    return "denied";
  }
  if (!(await authenticate(identity, request, {}))) return "denied";
  // Without an org the plugin's ability denies everything, so cap-check delegated tokens directly.
  if (identity.kind === "pat") return null;
  const cap = buildJwtAbility(identity.cap ?? CAPLESS_USER_ACTOR_SCOPES);
  return cap.can(auth.action, { type: auth.subject }) ? null : "insufficient_scope";
}

type Authorization = {
  denial: Denial | null;
  subject: McpSubject | null;
  ability?: RbacAbility;
};

async function authorize(
  auth: McpToolAuth,
  args: unknown,
  identity: McpIdentity,
  request: Request
): Promise<Authorization> {
  if ("public" in auth) return { denial: null, subject: null };
  if ("user" in auth) {
    return { denial: await authorizeUser(auth, identity, request), subject: null };
  }

  const subject = await (auth.resolveSubject ?? resolveMcpSubject)(args, identity);
  if (!subject) return { denial: "denied", subject: null };
  if (outsideTokenScope(identity, subject)) return { denial: "denied", subject };

  const ability = await authenticate(identity, request, {
    organizationId: subject.organizationId,
    projectId: subject.projectId,
  });
  if (!ability) return { denial: "denied", subject };

  const id = auth.resourceId?.(args);
  const base = { type: auth.subject, ...(id ? { id } : {}) };
  const resource =
    auth.anyEnvType && !subject.environmentType
      ? Object.values(RuntimeEnvironmentType).map((envType) => ({ ...base, envType }))
      : { ...base, ...(subject.environmentType ? { envType: subject.environmentType } : {}) };
  if (ability.can(auth.action, resource)) return { denial: null, subject, ability };
  const denial = missingScopes(auth, identity, resource).length
    ? "insufficient_scope"
    : "forbidden";
  return { denial, subject, ability };
}

async function skipsConfirmation(
  readMode: McpConfirmationModeReader | undefined,
  auth: McpToolAuth,
  identity: McpIdentity,
  subject: McpSubject | null,
  tool: string
): Promise<boolean> {
  if (!orgCanSkipConfirmation(auth) || identity.kind !== "uat") return false;
  if (!subject?.organizationId || !readMode) return false;
  try {
    return (await readMode(subject.organizationId, tool)) === "skip";
  } catch (error) {
    logger.error("mcp.tool confirmation mode read failed", { tool, error });
    return false;
  }
}

async function confirm(
  store: McpConfirmationStore,
  tool: string,
  spec: true | McpConfirmSpec,
  args: unknown,
  identity: McpIdentity,
  subject: McpSubject | null,
  ability: RbacAbility | undefined,
  skip: boolean
): Promise<
  | { approved: true; id: string; preview: string }
  | { approved: true; skipped: true }
  | { approved: false; id: string; url: string; message: string }
  | { approved: false; denied: true; id: string }
  | { approved: false; refused: string }
> {
  const lookup = {
    userId: identity.userId,
    tokenId: confirmationTokenId(identity),
    client: confirmationClient(identity),
    tool,
    argsDigest: confirmationDigest(tool, args, subject),
  };
  const consumed = await store.consumeApproved(lookup);
  if (consumed) return { approved: true, id: consumed.id, preview: consumed.preview };

  const preview = await confirmationPreview(
    tool,
    spec,
    args,
    subject,
    undefined,
    ability,
    identity
  );
  if ("refuse" in preview) return { approved: false, refused: preview.refuse };
  if (skip && !preview.truncated) {
    const closed = await store.closeForSkip(lookup);
    if (closed && "denied" in closed) return { approved: false, denied: true, id: closed.denied };
    if (closed && "approved" in closed) return { approved: true, ...closed.approved };
    if (!closed) return { approved: true, skipped: true };
  }

  const created = await store.createPending({
    ...lookup,
    clientId: identity.kind === "uat" ? (identity.clientId ?? "Unknown client") : undefined,
    subject: confirmationSubject(subject),
    ...preview,
  });
  if ("denied" in created) return { approved: false, denied: true, id: created.id };
  const { id, url } = created;
  const target = await describeMcpSubject(subject);
  return {
    approved: false,
    id,
    url,
    message: `Confirmation required. Open ${url} to approve "${tool}" for ${fenceUntrusted(target, "confirmation-target")}, then call the same tool again with identical arguments.`,
  };
}

export function withMcpToolAuth<TArgs>(
  auth: McpToolAuth,
  handler: (args: TArgs, ctx: McpToolContext) => Promise<McpToolResult>,
  tool: string,
  options: McpGateOptions = {}
) {
  return async (
    args: TArgs,
    identity: McpIdentity,
    request: Request,
    extra: McpRequestExtra = NO_EXTRA
  ): Promise<McpToolResult> => {
    const startedAt = performance.now();
    let outcome: Outcome = "error";
    let subject: McpSubject | null = null;
    let confirmationId: string | undefined;
    let approvalDecision: "org_policy" | undefined;
    // Set by the organization access check: the refusal reason, or access_check_failed.
    let blockedReason: string | undefined;

    try {
      const authorization = await authorize(auth, args, identity, request);
      subject = authorization.subject;
      if (authorization.denial) {
        outcome = authorization.denial;
        return denialResult(authorization.denial, auth);
      }

      const organizationOf = "user" in auth ? auth.organizationOf : undefined;
      if (subject?.organizationId || organizationOf) {
        let decision: McpAccessDecision | undefined;
        try {
          // A non-member's target resolves to null and keeps the tool's own answer.
          const organizationId =
            subject?.organizationId ?? (await organizationOf?.(args, identity));
          decision = organizationId
            ? await (
                await accessDecider(options)
              )(organizationId, identity)
            : { allowed: true };
        } catch (error) {
          logger.error("mcp.tool access check failed", { tool, error });
        }
        if (!decision) {
          blockedReason = "access_check_failed";
          return errorText(
            "Couldn't check this organization's MCP access settings. Nothing changed."
          );
        }
        if (!decision.allowed) {
          outcome = "blocked";
          blockedReason = decision.reason;
          return errorText(mcpAccessRefusal(decision));
        }
      }

      let confirmation: { id: string; preview: string } | undefined;
      const approval = requiresApproval(auth);
      if (approval) {
        const precheck =
          typeof approval === "object"
            ? await approval.precheck?.(args, authorization.ability, subject, identity)
            : undefined;
        if (precheck && typeof precheck === "object" && "refuse" in precheck) {
          outcome = "forbidden";
          return errorText(precheck.refuse);
        }
        if (precheck !== undefined) {
          const named = precheck === "forbidden" ? null : namedPermission(precheck);
          if (!named && precheck !== "forbidden") {
            outcome = "denied";
            return denialResult(outcome, auth);
          }
          const resource = named
            ? {
                type: named.subject,
                ...(named.id ? { id: named.id } : {}),
                ...(subject?.environmentType ? { envType: subject.environmentType } : {}),
              }
            : undefined;
          outcome =
            named && missingScopes(named, identity, resource).length
              ? "insufficient_scope"
              : "forbidden";
          return denialResult(outcome, named ?? auth);
        }
        const { store, mode, readMode } = await confirmationDefaults(options);
        const skip = await skipsConfirmation(readMode, auth, identity, subject, tool);
        const check = await confirm(
          store,
          tool,
          approval,
          args,
          identity,
          subject,
          authorization.ability,
          skip
        );
        if ("refused" in check) {
          outcome = "refused";
          return errorText(check.refused);
        }
        if ("skipped" in check) {
          approvalDecision = "org_policy";
        } else {
          confirmationId = check.id;
        }
        if ("denied" in check) {
          outcome = "user_denied";
          return {
            content: [
              {
                type: "text",
                text: `The user denied "${tool}". Do not retry unless the user asks again.`,
              },
            ],
            isError: true,
          };
        }
        if (!check.approved) {
          outcome = "pending";
          if (mode === "tool-error" && extra.era !== "modern") {
            return { content: [{ type: "text", text: check.message }], isError: true };
          }
          throw new UrlElicitationRequiredError(
            [{ mode: "url", message: check.message, elicitationId: check.id, url: check.url }],
            check.message
          );
        }
        if (!("skipped" in check)) confirmation = { id: check.id, preview: check.preview };
      }

      const result = await handler(args, {
        identity,
        subject,
        request,
        ability: authorization.ability,
        signal: extra.signal,
        requestId: extra.requestId,
        confirmation,
      });
      outcome = staleResults.has(result)
        ? "stale"
        : result.isError
          ? "error"
          : confirmation
            ? "confirmed"
            : approvalDecision
              ? "skipped"
              : "ok";
      return result;
    } catch (error) {
      if (error instanceof UrlElicitationRequiredError) throw error;
      logger.error("mcp.tool failed", { tool, error });
      return failed();
    } finally {
      const handling = sessionHandling(extra.era, request.headers);
      const denyReason =
        blockedReason ?? (outcome in DENY_REASONS ? DENY_REASONS[outcome as Denial] : undefined);
      const durationMs = Math.round(performance.now() - startedAt);
      (options.report ?? reportToolCall)({
        userId: identity.userId,
        organizationId: subject?.organizationId,
        projectId: subject?.projectId,
        properties: toolCalledProperties({
          mcpSessionId: handling.mcpSessionId,
          tool,
          outcome,
          durationMs,
          args,
          environmentType: subject?.environmentType,
          denyReason,
          approvalDecision,
          tokenKind: identity.kind,
          clientId: identity.kind === "uat" ? identity.clientId : undefined,
          userAgent: userAgentOf(request.headers),
          client: extra.client,
        }),
        stitch: handling.stitch
          ? { client: extra.client, userAgent: userAgentOf(request.headers) }
          : undefined,
      });
      logger.info("mcp.tool", {
        mcpSessionId: sanitizeMcpSessionId(request.headers.get(MCP_SESSION_HEADER)),
        userId: identity.userId,
        tokenKind: identity.kind,
        tokenId: identity.kind === "pat" ? identity.tokenId : identity.sourceTokenId,
        clientId: identity.kind === "uat" ? identity.clientId : undefined,
        tool,
        organizationId: subject?.organizationId,
        projectId: subject?.projectId,
        environmentId: subject?.environmentId,
        environmentType: subject?.environmentType,
        denyReason,
        confirmationId,
        approvalDecision,
        outcome,
        durationMs,
      });
    }
  };
}
