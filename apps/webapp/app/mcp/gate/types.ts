import type { RuntimeEnvironmentType } from "@trigger.dev/database";
import type { RbacScopeAction, RbacScopeResourceType } from "@trigger.dev/plugins";
import type { RbacAbility } from "@trigger.dev/rbac";
import type { McpClientIdentity } from "../sessionTelemetry";
import type { McpIdentity } from "../types";

export type { McpIdentity } from "../types";

export type McpSubject = {
  organizationId: string;
  projectId?: string;
  environmentId?: string;
  environmentType?: RuntimeEnvironmentType;
};

export type McpApprovalClass = "required" | "configurable" | "none";

export type McpRefusalKind =
  | "missing_project"
  | "missing_environment"
  | "missing_branch"
  | "not_authorized"
  | "insufficient_scope"
  | "forbidden"
  | "remote_mcp_not_enabled"
  | "policy_blocked"
  | "access_check_failed"
  | "refused"
  | "user_denied"
  | "not_found"
  | "run_elsewhere";

export type McpErrorKind =
  | "concurrency_limit"
  | "invalid_query"
  | "execution_failed"
  | "not_found"
  | "invalid_input"
  | "scope_refused"
  | "environment_not_found"
  | "error";

export type McpFoundBy = "run_id_project" | "run_id_environment";

export type McpPreviewRefusal = { refuse: string; kind?: McpRefusalKind };

export type McpPrecheckDenial =
  | "forbidden"
  | { action: RbacScopeAction; subject: RbacScopeResourceType; id?: string };

export type McpAuthorizeFor = (args: unknown) => Promise<McpSubject | null>;

export type McpConfirmSpec<A = unknown> = {
  /**
   * The ability is undefined for `user: true` tools; a check that relies on it must deny then.
   * Return `{ action, subject, id? }` to name the missing permission; `id` narrows the token-scope check only.
   * Return `{ refuse }` to deny with that text.
   */
  precheck?: (
    args: A,
    ability: RbacAbility | undefined,
    subject: McpSubject | null,
    identity: McpIdentity
  ) =>
    | McpPrecheckDenial
    | McpPreviewRefusal
    | void
    | Promise<McpPrecheckDenial | McpPreviewRefusal | void>;
  preview: (
    args: A,
    subject: McpSubject | null,
    ability?: RbacAbility,
    identity?: McpIdentity,
    authorizeFor?: McpAuthorizeFor
  ) => string | McpPreviewRefusal | Promise<string | McpPreviewRefusal>;
};

export type McpToolAuth =
  | { public: true }
  /** No project subject: the handler must filter by `identity.userId` membership itself. */
  | {
      user: true;
      action: string;
      subject: string;
      confirm?: boolean | McpConfirmSpec;
      approval?: McpApprovalClass;
      /** The organization the call targets, when its args name one; the gate checks its MCP access settings first. */
      organizationOf?: (args: any, identity: McpIdentity) => Promise<string | null>;
    }
  | {
      action: string;
      subject: string;
      /** The token scope that grants the action, when it is not `action:subject` itself. */
      scope?: string;
      confirm?: boolean | McpConfirmSpec;
      approval?: McpApprovalClass;
      /** A project-wide subject passes when the right holds in any environment type; the tool checks each. */
      anyEnvType?: true;
      resourceId?: (args: any) => string | undefined;
      resolveSubject?: (args: unknown, identity: McpIdentity) => Promise<McpSubject | null>;
    };

export type McpRequestExtra = {
  signal: AbortSignal;
  requestId: string | number;
  era?: "legacy" | "modern";
  client?: McpClientIdentity;
  /** The caller left out `environment`, so the schema default was used. */
  environmentDefaulted?: true;
};

export type McpToolContext = {
  identity: McpIdentity;
  subject: McpSubject | null;
  request: Request;
  /** Set for project-scoped tools only. */
  ability?: RbacAbility;
  signal: AbortSignal;
  requestId: string | number;
  era?: "legacy" | "modern";
  confirmation?: { id: string; preview: string };
  authorizeFor?: McpAuthorizeFor;
};
