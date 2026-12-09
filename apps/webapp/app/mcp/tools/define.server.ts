import { z } from "zod";
import { env } from "~/env.server";
import { findEnvironmentById } from "~/models/runtimeEnvironment.server";
import { requiresApproval } from "../gate/approval.server";
import type { McpErrorKind, McpToolAuth } from "../gate/types";
import {
  withMcpToolAuth,
  type McpToolContext,
  type McpToolResult,
} from "../gate/withMcpToolAuth.server";
import type { McpToolDefinition } from "../registry.server";
import { invalidArguments, plainError } from "./format/toolErrors";
import { RunEnvironmentArgument, RunProjectRefArgument } from "./schemas/common";

export const dashboardUrl = (path: string) => `${env.APP_ORIGIN}${path}`;

export function textResult(text: string): McpToolResult {
  return { content: [{ type: "text", text }] };
}

export const errorResult = plainError;

/** Parses args first so schema defaults (environment) reach the auth gate. */
export function defineReadTool<S extends z.ZodRawShape>(tool: {
  name: string;
  title: string;
  description: string;
  shape: S;
  auth: McpToolAuth;
  thrownErrorKind?: McpErrorKind;
  openWorld?: true;
  run: (input: z.output<z.ZodObject<S>>, ctx: McpToolContext) => Promise<McpToolResult>;
}): McpToolDefinition {
  const schema = z.object(tool.shape);
  const gated = withMcpToolAuth(tool.auth, tool.run, tool.name, {
    thrownErrorKind: tool.thrownErrorKind,
    ...("projectRef" in tool.shape ? { projectArgument: true as const } : {}),
    ...(runIdRequired(tool.shape) ? { runArgument: true as const } : {}),
    ...(acceptedEnvironments(tool.shape) ? { environments: acceptedEnvironments(tool.shape) } : {}),
  });

  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: runIdRequired(tool.shape)
      ? { ...tool.shape, projectRef: RunProjectRefArgument, environment: RunEnvironmentArgument }
      : withPublishedDefault(tool.shape),
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: tool.openWorld ?? false,
      title: tool.title,
    },
    confirm: requiresApproval(tool.auth) !== false,
    auth: tool.auth,
    handler: async (args, identity, request, extra) => {
      const parsed = schema.safeParse(args ?? {});
      if (!parsed.success) return errorResult(invalidArguments(parsed.error.issues));
      const defaulted =
        "environment" in tool.shape &&
        (args as { environment?: unknown } | null)?.environment === undefined;
      return gated(
        parsed.data,
        identity,
        request,
        defaulted
          ? {
              signal: new AbortController().signal,
              requestId: "",
              ...extra,
              environmentDefaulted: true,
            }
          : extra
      );
    },
  };
}

function withPublishedDefault(shape: z.ZodRawShape): z.ZodRawShape {
  const field = shape.environment;
  if (!(field instanceof z.ZodDefault)) return shape;
  const inner = field.removeDefault() as z.ZodType;
  return {
    ...shape,
    environment: z.optional(inner).meta({ default: field.parse(undefined) }),
  };
}

const enumOptions = (field: unknown): unknown =>
  field && typeof field === "object" && !("options" in field) && "unwrap" in field
    ? enumOptions((field as { unwrap: () => unknown }).unwrap())
    : (field as { options?: unknown } | undefined)?.options;

function acceptedEnvironments(shape: z.ZodRawShape): readonly string[] | undefined {
  const options = enumOptions(shape.environment);
  return Array.isArray(options) ? options.map(String) : undefined;
}

const runIdRequired = (shape: z.ZodRawShape) =>
  shape.runId !== undefined && shape.runId._zod.optin === undefined;

export async function resolveToolEnvironment(ctx: McpToolContext) {
  const { projectId, environmentId } = ctx.subject ?? {};
  if (!projectId || !environmentId) return null;

  const environment = await findEnvironmentById(environmentId);
  return environment?.projectId === projectId ? environment : null;
}
