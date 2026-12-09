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
import type { QueryConcurrencyLane, QueryConcurrencyWait } from "~/services/queryService.server";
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
import { TTL_SECONDS, type McpConfirmationStore } from "../confirm/store.server";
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
import {
  echo,
  environmentUnavailable,
  projectNotFound,
  projectRefMissing,
} from "../tools/format/toolErrors";
import { fenceUntrusted } from "./fence.server";
import { LIST_PROJECTS_AUTH, listUsableProjects } from "../tools/projectsList.server";
import { LIST_ENVIRONMENTS_AUTH, listedEnvironmentsWhere } from "../tools/environmentsList.server";
import { $replica } from "~/db.server";
import { resolveMcpSubject, resolveMcpSubjectWithReason } from "./resolveSubject.server";
import { findRunEnvironment, findRunProjectId } from "../tools/runEnvironment.server";
import type {
  McpAuthorizeFor,
  McpFoundBy,
  McpErrorKind,
  McpRefusalKind,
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
  /** The error kind reported when the handler throws. */
  thrownErrorKind?: McpErrorKind;
  /** The tool's input declares `projectRef`, so a call without one is answered by name. */
  projectArgument?: true;
  /** The tool's input requires `runId`, so a call without an environment uses the run's. */
  runArgument?: true;
  /** The environments the tool's input accepts, when it takes one. */
  environments?: readonly string[];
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
const refusalKinds = new WeakMap<McpToolResult, McpRefusalKind>();

export const markRefusal = (result: McpToolResult, kind: McpRefusalKind): McpToolResult => {
  refusalKinds.set(result, kind);
  return result;
};

const errorKinds = new WeakMap<McpToolResult, McpErrorKind>();

export const markErrorKind = (result: McpToolResult, kind: McpErrorKind): McpToolResult => {
  errorKinds.set(result, kind);
  return result;
};

const concurrencyWaits = new WeakMap<McpToolResult, QueryConcurrencyWait>();
const concurrencyLanes = new WeakMap<McpToolResult, QueryConcurrencyLane>();

export const markConcurrencyLane = (
  result: McpToolResult,
  lane: QueryConcurrencyLane
): McpToolResult => {
  concurrencyLanes.set(result, lane);
  return result;
};

export const markConcurrencyWait = (
  result: McpToolResult,
  wait: QueryConcurrencyWait
): McpToolResult => {
  concurrencyWaits.set(result, wait);
  return result;
};

const DENIAL_KINDS: Record<Denial, McpRefusalKind> = {
  denied: "not_authorized",
  insufficient_scope: "insufficient_scope",
  forbidden: "forbidden",
};

const textLength = (result: McpToolResult) =>
  result.content.reduce((total, part) => total + part.text.length, 0);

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

const boundToken = (identity: McpIdentity) =>
  identity.kind === "uat" && !!(identity.organizationId || identity.environmentId);

async function authorizeUser(
  auth: { action: string; subject: string },
  identity: McpIdentity,
  request: Request
): Promise<Denial | null> {
  if (boundToken(identity)) return "denied";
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
  missingProjectRef?: true;
  unknownProject?: true;
  missingEnvironment?: "environment" | "branch";
};

type ProjectAuth = Exclude<McpToolAuth, { public: true } | { user: true }>;

/** Only a caller the project itself admits learns that its environment is missing. */
async function authorizeMissingEnvironment(
  auth: ProjectAuth,
  args: unknown,
  identity: McpIdentity,
  request: Request,
  failure: { failed: "environment" | "branch"; organizationId: string; projectId: string }
): Promise<Authorization> {
  const subject = { organizationId: failure.organizationId, projectId: failure.projectId };
  if (outsideTokenScope(identity, subject)) return { denial: "denied", subject };
  const ability = await authenticate(identity, request, subject);
  if (!ability) return { denial: "denied", subject };
  const id = auth.resourceId?.(args);
  const resource = Object.values(RuntimeEnvironmentType).map((envType) => ({
    type: auth.subject,
    envType,
    ...(id ? { id } : {}),
  }));
  if (!ability.can(auth.action, resource)) return { denial: "denied", subject };
  return { denial: "denied", subject, missingEnvironment: failure.failed };
}

function hasProjectRef(args: unknown): boolean {
  const projectRef = (args as { projectRef?: unknown } | null)?.projectRef;
  return typeof projectRef === "string" && projectRef.length > 0;
}

async function authorize(
  auth: McpToolAuth,
  args: unknown,
  identity: McpIdentity,
  request: Request,
  projectArgument?: true
): Promise<Authorization> {
  if ("public" in auth) return { denial: null, subject: null };
  if ("user" in auth) {
    return { denial: await authorizeUser(auth, identity, request), subject: null };
  }
  if (projectArgument && !hasProjectRef(args)) {
    return { denial: "denied", subject: null, missingProjectRef: true };
  }

  const resolution = auth.resolveSubject
    ? { subject: await auth.resolveSubject(args, identity) }
    : await resolveMcpSubjectWithReason(args, identity);
  if ("organizationId" in resolution) {
    return authorizeMissingEnvironment(auth, args, identity, request, resolution);
  }
  const subject = "subject" in resolution ? resolution.subject : null;
  if (!subject) {
    const unknownProject = !auth.resolveSubject && hasProjectRef(args);
    return { denial: "denied", subject: null, ...(unknownProject ? { unknownProject } : {}) };
  }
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

async function usableProjects(identity: McpIdentity, request: Request) {
  try {
    if (await authorizeUser(LIST_PROJECTS_AUTH, identity, request)) return [];
    return (await listUsableProjects(identity)).items;
  } catch {
    return [];
  }
}

const ENVIRONMENT_ARGUMENTS: Array<[RuntimeEnvironmentType, string]> = [
  ["PRODUCTION", "prod"],
  ["STAGING", "staging"],
  ["PREVIEW", "preview"],
  ["DEVELOPMENT", "dev"],
];

async function usableEnvironments(
  projectRef: unknown,
  identity: McpIdentity,
  request: Request,
  accepted: readonly string[] | undefined
) {
  try {
    const listing = await authorize(LIST_ENVIRONMENTS_AUTH, { projectRef }, identity, request);
    const projectId = listing.subject?.projectId;
    if (listing.denial || !projectId) return [];
    const found = await $replica.runtimeEnvironment.findMany({
      where: listedEnvironmentsWhere(projectId, identity.userId),
      select: { type: true },
    });
    const types = new Set(found.map(({ type }) => type));
    return ENVIRONMENT_ARGUMENTS.filter(
      ([type, name]) => types.has(type) && (!accepted || accepted.includes(name))
    ).map(([, name]) => name);
  } catch {
    return [];
  }
}

async function authorizeRunEnvironment(
  auth: McpToolAuth,
  args: unknown,
  identity: McpIdentity,
  request: Request,
  options: McpGateOptions,
  tool: string
) {
  try {
    const { runId } = args as { runId?: unknown };
    if (typeof runId !== "string") return null;
    const project = await resolveMcpSubject(
      { ...(args as object), environment: undefined, branch: undefined },
      identity
    );
    if (!project?.projectId) return null;
    const found = await findRunEnvironment(runId, project.projectId);
    if (!found) return null;
    const candidate = { ...(args as object), environment: found.environment, branch: found.branch };
    const authorization = await authorize(
      auth,
      candidate,
      identity,
      request,
      options.projectArgument
    );
    if (authorization.denial || authorization.subject?.environmentId !== found.environmentId) {
      return null;
    }
    if (!(await accessAllowed(options, authorization.subject.organizationId, identity, tool))) {
      return null;
    }
    return { args: candidate, authorization, found };
  } catch {
    logger.warn("mcp run environment lookup failed");
    return null;
  }
}

async function findRunProject(args: unknown, projects: Awaited<ReturnType<typeof usableProjects>>) {
  try {
    const { runId } = args as { runId?: unknown };
    if (typeof runId !== "string") return null;
    const projectId = await findRunProjectId(
      runId,
      projects.map(({ id }) => id)
    );
    return projects.find(({ id }) => id === projectId) ?? null;
  } catch {
    logger.warn("mcp run project lookup failed");
    return null;
  }
}

const withEnvironmentLine = (
  result: McpToolResult,
  { environment, branch }: { environment: string; branch?: string },
  project?: { name: string; externalRef: string }
): McpToolResult => {
  const named =
    branch === undefined ? environment : `${environment}, branch ${echo(branch, "branch-name")}`;
  const found = `Environment: ${named} (found from the run ID)`;
  const line = project
    ? `Project: ${echo(project.name, "project-name")} (${project.externalRef}) · ${found}`
    : found;
  const [first, ...rest] = result.content;
  return {
    ...result,
    content: first
      ? [{ ...first, text: `${line}\n\n${first.text}` }, ...rest]
      : [{ type: "text", text: line }],
  };
};

async function accessAllowed(
  options: McpGateOptions,
  organizationId: string,
  identity: McpIdentity,
  tool: string
): Promise<boolean> {
  try {
    return (await (await accessDecider(options))(organizationId, identity)).allowed;
  } catch (error) {
    logger.error("mcp.tool access check failed", { tool, error });
    return false;
  }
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
  skip: boolean,
  authorizeFor: McpAuthorizeFor
): Promise<
  | { approved: true; id: string; preview: string }
  | { approved: true; skipped: true }
  | { approved: false; id: string; url: string; message: string }
  | { approved: false; denied: true; id: string }
  | { approved: false; refused: string; kind?: McpRefusalKind }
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
    identity,
    authorizeFor
  );
  if ("refuse" in preview) return { approved: false, refused: preview.refuse, kind: preview.kind };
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
    message: `Confirmation required. Open ${url} to approve "${tool}" for ${fenceUntrusted(target, "confirmation-target")}, then call the same tool again with identical arguments. The link is valid for ${TTL_SECONDS / 60} minutes from the first request.`,
  };
}

const asksForText = (value: string | null) => value?.trim().toLowerCase() === "text";

function pendingAsText(
  request: Request,
  mode: "rpc-error" | "tool-error",
  era: McpRequestExtra["era"]
) {
  return (
    asksForText(request.headers.get("x-trigger-confirmation")) ||
    asksForText(new URL(request.url).searchParams.get("confirmation")) ||
    (mode === "tool-error" && era !== "modern")
  );
}

export function withMcpToolAuth<TArgs>(
  auth: McpToolAuth,
  handler: (args: TArgs, ctx: McpToolContext) => Promise<McpToolResult>,
  tool: string,
  options: McpGateOptions = {}
) {
  return async (
    givenArgs: TArgs,
    identity: McpIdentity,
    request: Request,
    extra: McpRequestExtra = NO_EXTRA
  ): Promise<McpToolResult> => {
    let args = givenArgs;
    const startedAt = performance.now();
    let outcome: Outcome = "error";
    let subject: McpSubject | null = null;
    let confirmationId: string | undefined;
    let approvalDecision: "org_policy" | undefined;
    // Set by the organization access check: the refusal reason, or access_check_failed.
    let blockedReason: string | undefined;
    let refusalKind: McpRefusalKind | undefined;
    let errorKind: McpErrorKind | undefined;
    let concurrencyWait: QueryConcurrencyWait | undefined;
    let concurrencyLane: QueryConcurrencyLane | undefined;
    let foundBy: McpFoundBy | undefined;
    let resultChars = 0;
    const answer = (result: McpToolResult, kind?: McpRefusalKind, error?: McpErrorKind) => {
      refusalKind = kind;
      errorKind = error;
      resultChars = textLength(result);
      return result;
    };
    const authorizeFor: McpAuthorizeFor = async (other) => {
      const again = await authorize(auth, other, identity, request, options.projectArgument);
      if (again.denial || !again.subject) return null;
      const allowed = await accessAllowed(options, again.subject.organizationId, identity, tool);
      return allowed ? again.subject : null;
    };

    try {
      const runLookup =
        options.runArgument &&
        extra.environmentDefaulted &&
        (args as { branch?: unknown }).branch === undefined;
      const runProjects =
        runLookup && !hasProjectRef(args) && !boundToken(identity)
          ? await usableProjects(identity, request)
          : undefined;
      const runProject = runProjects ? await findRunProject(args, runProjects) : null;
      const runEnvironment = runLookup
        ? await authorizeRunEnvironment(
            auth,
            runProject ? { ...(args as object), projectRef: runProject.externalRef } : args,
            identity,
            request,
            options,
            tool
          )
        : null;
      if (runEnvironment) foundBy = runProject ? "run_id_project" : "run_id_environment";
      if (runEnvironment) args = runEnvironment.args as TArgs;
      const authorization =
        runEnvironment?.authorization ??
        (await authorize(auth, args, identity, request, options.projectArgument));
      subject = authorization.subject;
      if (authorization.denial) {
        outcome = authorization.denial;
        if (
          authorization.missingEnvironment &&
          subject &&
          (await accessAllowed(options, subject.organizationId, identity, tool))
        ) {
          const { environment, branch, projectRef } = args as {
            environment?: unknown;
            branch?: unknown;
            projectRef?: unknown;
          };
          return answer(
            errorText(
              environmentUnavailable(tool, {
                failed: authorization.missingEnvironment,
                environment: String(environment),
                branch: typeof branch === "string" ? branch : undefined,
                defaulted: extra.environmentDefaulted === true,
                usable: await usableEnvironments(
                  projectRef,
                  identity,
                  request,
                  options.environments
                ),
              })
            ),
            authorization.missingEnvironment === "branch" ? "missing_branch" : "missing_environment"
          );
        }
        if (authorization.missingProjectRef) {
          const projects = boundToken(identity)
            ? []
            : (runProjects ?? (await usableProjects(identity, request)));
          return answer(
            errorText(
              projectRefMissing(
                tool,
                !boundToken(identity),
                projects,
                options.environments !== undefined
              )
            ),
            "missing_project"
          );
        }
        if (authorization.unknownProject && !boundToken(identity)) {
          const { projectRef } = args as { projectRef: string };
          return answer(errorText(projectNotFound(tool, projectRef)), "not_found");
        }
        return answer(denialResult(authorization.denial, auth), DENIAL_KINDS[authorization.denial]);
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
          return answer(
            errorText("Couldn't check this organization's MCP access settings. Nothing changed."),
            "access_check_failed"
          );
        }
        if (!decision.allowed) {
          outcome = "blocked";
          blockedReason = decision.reason;
          return answer(
            errorText(mcpAccessRefusal(decision)),
            decision.reason === "remote_mcp_not_enabled"
              ? "remote_mcp_not_enabled"
              : "policy_blocked"
          );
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
          return answer(errorText(precheck.refuse), precheck.kind ?? "refused");
        }
        if (precheck !== undefined) {
          const named = precheck === "forbidden" ? null : namedPermission(precheck);
          if (!named && precheck !== "forbidden") {
            outcome = "denied";
            return answer(denialResult(outcome, auth), DENIAL_KINDS[outcome]);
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
          return answer(denialResult(outcome, named ?? auth), DENIAL_KINDS[outcome]);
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
          skip,
          authorizeFor
        );
        if ("refused" in check) {
          outcome = "refused";
          return answer(errorText(check.refused), check.kind ?? "refused");
        }
        if ("skipped" in check) {
          approvalDecision = "org_policy";
        } else {
          confirmationId = check.id;
        }
        if ("denied" in check) {
          outcome = "user_denied";
          return answer(
            {
              content: [
                {
                  type: "text",
                  text: `The user denied "${tool}". Do not retry unless the user asks again.`,
                },
              ],
              isError: true,
            },
            "user_denied"
          );
        }
        if (!check.approved) {
          outcome = "pending";
          if (pendingAsText(request, mode, extra.era)) {
            return answer({ content: [{ type: "text", text: check.message }], isError: true });
          }
          throw new UrlElicitationRequiredError(
            [{ mode: "url", message: check.message, elicitationId: check.id, url: check.url }],
            check.message
          );
        }
        if (!("skipped" in check)) confirmation = { id: check.id, preview: check.preview };
      }

      const handled = await handler(args, {
        identity,
        subject,
        request,
        ability: authorization.ability,
        signal: extra.signal,
        requestId: extra.requestId,
        era: extra.era,
        confirmation,
        authorizeFor,
      });
      const result = runEnvironment
        ? withEnvironmentLine(handled, runEnvironment.found, runProject ?? undefined)
        : handled;
      outcome = staleResults.has(handled)
        ? "stale"
        : result.isError
          ? "error"
          : confirmation
            ? "confirmed"
            : approvalDecision
              ? "skipped"
              : "ok";
      concurrencyWait = concurrencyWaits.get(handled);
      concurrencyLane = concurrencyLanes.get(handled);
      return answer(result, refusalKinds.get(handled), errorKinds.get(handled));
    } catch (error) {
      if (error instanceof UrlElicitationRequiredError) throw error;
      logger.error("mcp.tool failed", { tool, error });
      errorKind = options.thrownErrorKind;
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
          refusalKind,
          errorKind,
          concurrencyWait,
          concurrencyLane,
          resultChars,
          foundBy,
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
        refusalKind,
        errorKind,
        concurrencyWaitOutcome: concurrencyWait?.outcome,
        concurrencyWaitMs: concurrencyWait?.waitMs,
        concurrencyWaitAttempts: concurrencyWait?.attempts,
        concurrencyLane,
        resultChars,
        foundBy,
        confirmationId,
        approvalDecision,
        outcome,
        durationMs,
      });
    }
  };
}
