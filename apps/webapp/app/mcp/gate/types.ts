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

export type McpPreviewRefusal = { refuse: string };

export type McpPrecheckDenial =
  | "forbidden"
  | { action: RbacScopeAction; subject: RbacScopeResourceType; id?: string };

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
    identity?: McpIdentity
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
};

export type McpToolContext = {
  identity: McpIdentity;
  subject: McpSubject | null;
  request: Request;
  /** Set for project-scoped tools only. */
  ability?: RbacAbility;
  signal: AbortSignal;
  requestId: string | number;
  confirmation?: { id: string; preview: string };
};
