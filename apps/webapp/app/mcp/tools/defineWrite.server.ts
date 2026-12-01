import type { z } from "zod";
import { fenceUntrusted } from "../gate/fence.server";
import type { McpConfirmSpec, McpToolAuth } from "../gate/types";
import { markStale, type McpToolContext, type McpToolResult } from "../gate/withMcpToolAuth.server";
import type { McpApprovalClass, McpToolDefinition } from "../registry.server";
import { defineReadTool, errorResult } from "./define.server";

type WriteAuth = Extract<McpToolAuth, { action: string }>;

export function defineWriteTool<S extends z.ZodRawShape>(tool: {
  name: string;
  title: string;
  description: string;
  shape: S;
  auth: WriteAuth;
  approval: McpApprovalClass;
  confirm?: McpConfirmSpec<z.output<z.ZodObject<S>>>;
  run: (input: z.output<z.ZodObject<S>>, ctx: McpToolContext) => Promise<McpToolResult>;
}): McpToolDefinition {
  const { confirm, approval, ...rest } = tool;

  return {
    ...defineReadTool({
      ...rest,
      auth: { ...tool.auth, approval, confirm: (confirm as McpConfirmSpec | undefined) ?? true },
    }),
    annotations: { title: tool.title, readOnlyHint: false, destructiveHint: true },
    approval,
  };
}

export const fencedError = (message: string, source: string) =>
  errorResult(fenceUntrusted(message, source));

export const staleAnswer = (toError: (text: string) => McpToolResult = errorResult) =>
  markStale(
    toError(
      "What this change would do has changed since it was approved. Call the tool again to get a new confirmation."
    )
  );

/** A guarded write lost to a concurrent change: stale for an approved call, plain otherwise. */
export const changedMeanwhile = (
  ctx: McpToolContext,
  toError: (text: string) => McpToolResult = errorResult
) =>
  ctx.confirmation
    ? staleAnswer(toError)
    : toError("This changed meanwhile, so nothing changed. Call the tool again.");

export function staleApproval(
  ctx: McpToolContext,
  rebuilt: string,
  toError: (text: string) => McpToolResult = errorResult
): McpToolResult | undefined {
  if (!ctx.confirmation || ctx.confirmation.preview === rebuilt) return undefined;
  return staleAnswer(toError);
}
