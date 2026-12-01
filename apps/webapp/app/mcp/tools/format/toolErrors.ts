import type { McpToolResult } from "../../gate/withMcpToolAuth.server";
import { untrusted } from "./logFields";

const ECHO_CHARS = 128;
const SAFE_VALUE = /^[A-Za-z0-9_.:-]{1,128}$/;

/** A tool error as plain text, the same form the confirmation gate uses for a refusal. */
export const plainError = (text: string): McpToolResult => ({
  content: [{ type: "text", text }],
  isError: true,
});

/** Caller text echoed back: bare when it is a plain token, fenced and clipped otherwise. */
export const echo = (value: string, source: string, maxChars = ECHO_CHARS) =>
  SAFE_VALUE.test(value) ? value : untrusted(value, source, maxChars);

/** Caller text that may hold newlines or markup, always fenced and clipped. */
export const fence = (value: string, source: string, maxChars = ECHO_CHARS) =>
  untrusted(value, source, maxChars);

export const ENVIRONMENT_NOT_FOUND =
  "The environment of this connection was not found. Use list_environments to see the environments you can use.";

export const NO_WORKER =
  "This environment has no deployed worker yet. Deploy your tasks or start the dev server, then try again.";

export const notFound = (what: string, value: string, source: string, tool: string) =>
  `${what} ${echo(value, source)} was not found in this environment. Use ${tool} to find it.`;

export const webhookEndpointNotFound = (id: string) =>
  notFound("Webhook endpoint", id, "webhook-endpoint-id", "list_webhook_endpoints");

export const webhookDeliveryNotFound = (id: string) =>
  notFound("Webhook delivery", id, "webhook-delivery-id", "list_webhook_deliveries");

export const sessionNotFound = (id: string) =>
  notFound("Session", id, "session-id", "list_sessions");

export const NO_SESSION_CHANNELS =
  "Session channels are not supported by the realtime storage of this environment.";

/** A refusal from a service, its text fenced and our next step outside the fence. */
export const refused = (what: string, message: string, source: string, next: string) =>
  `${what} was refused: ${fence(message, source, 500)}. ${next}`;

export const invalidCursor = (tool: string) =>
  `The cursor is not valid. Call ${tool} without a cursor to start from the first page.`;

/** `nameOf` maps a body path back to the tool's argument name, for tools that re-shape their input. */
export const invalidArguments = (
  issues: ReadonlyArray<{ path: PropertyKey[]; message: string }>,
  nameOf: (path: PropertyKey[]) => string = (path) => path.map(String).join(".") || "(input)"
) =>
  `Invalid arguments. Fix these and call the tool again:\n${fence(
    issues.map((issue) => `${nameOf(issue.path)}: ${issue.message}`).join("\n"),
    "invalid-arguments",
    1_000
  )}`;
