import type { McpConfirmSpec, McpToolAuth } from "./types";

export function requiresApproval(auth: McpToolAuth): boolean | McpConfirmSpec {
  if ("public" in auth) return false;
  if (auth.confirm !== undefined) return auth.confirm;
  return auth.action !== "read";
}

/** Whether an organization setting may let this tool skip its confirmation. */
export function orgCanSkipConfirmation(auth: McpToolAuth): boolean {
  if ("public" in auth || "user" in auth) return false;
  return auth.approval === "configurable" && requiresApproval(auth) !== false;
}
