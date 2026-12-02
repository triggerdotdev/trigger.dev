import { logger } from "~/services/logger.server";
import type { McpAuthorizeFor, McpRefusalKind, McpSubject } from "../gate/types";
import { runElsewhere, runNotFound } from "./format/runs";
import type { SearchedEnvironment } from "./format/toolErrors";
import { findRunEnvironment } from "./runEnvironment.server";

export async function runNotFoundAnswer(
  input: { runId: string } & SearchedEnvironment,
  tool: string,
  subject: McpSubject | null,
  authorizeFor: McpAuthorizeFor | undefined
): Promise<{ text: string; kind: McpRefusalKind }> {
  const notFound = { text: runNotFound(input.runId, input), kind: "not_found" as const };
  if (!subject?.projectId || !authorizeFor) return notFound;

  try {
    const found = await findRunEnvironment(input.runId, subject.projectId);
    if (!found || found.environmentId === subject.environmentId) return notFound;

    const actual = { environment: found.environment, branch: found.branch };
    const allowed = await authorizeFor({ ...input, ...actual });
    return allowed?.environmentId === found.environmentId
      ? { text: runElsewhere(input.runId, tool, input, actual), kind: "run_elsewhere" }
      : notFound;
  } catch {
    logger.warn("mcp run pointer lookup failed");
    return notFound;
  }
}
