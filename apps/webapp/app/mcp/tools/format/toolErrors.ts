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

export type SearchedEnvironment = { environment?: string; branch?: string };

export const searchedEnvironment = ({ environment, branch }: SearchedEnvironment = {}) =>
  !environment
    ? "this environment"
    : branch
      ? `the ${environment} environment (branch ${echo(branch, "branch-name")})`
      : `the ${environment} environment`;

/** Lookups are environment-scoped, so this cannot tell whether the resource exists elsewhere. */
export const notFoundIn = (what: string, where: SearchedEnvironment | undefined, next: string) =>
  `${what} was not found in ${searchedEnvironment(where)}. ${next} It may be in another environment: pass environment (list them with list_environments).`;

const PROJECTS_SHOWN = 10;

export type UsableProject = {
  externalRef: string;
  name: string;
  organization: { id: string; title: string };
};

export const projectRefMissing = (
  tool: string,
  canListProjects: boolean,
  projects: UsableProject[] = [],
  takesEnvironment = true
) => {
  const missing = `${tool} needs projectRef.`;
  const withWhat = takesEnvironment ? "projectRef and the environment you want" : "projectRef";
  const again = `Call ${tool} again with ${withWhat}.`;
  if (!canListProjects) return `${missing} ${again}`;
  if (projects.length === 0) {
    return `${missing} Call list_projects to find the project, then call ${tool} again with ${withWhat}.`;
  }
  if (projects.length === 1)
    return `${missing} Use projectRef: ${projects[0]!.externalRef}. ${again}`;
  const groups = projects
    .slice(0, PROJECTS_SHOWN)
    .reduce<Array<{ organization: UsableProject["organization"]; refs: string[] }>>(
      (all, project) => {
        const ref = `${project.externalRef} (${echo(project.name, "project-name")})`;
        return all.some((group) => group.organization.id === project.organization.id)
          ? all.map((group) =>
              group.organization.id === project.organization.id
                ? { ...group, refs: [...group.refs, ref] }
                : group
            )
          : [...all, { organization: project.organization, refs: [ref] }];
      },
      []
    );
  const shown = groups
    .map(
      ({ organization, refs }) => `in ${echo(organization.title, "org-title")}: ${refs.join(", ")}`
    )
    .join("; ");
  const more =
    projects.length > PROJECTS_SHOWN
      ? ` … and ${projects.length - PROJECTS_SHOWN} more; call list_projects.`
      : "";
  return `${missing} Projects you can use: ${shown}.${more} ${again}`;
};

export const projectNotFound = (tool: string, projectRef: string) =>
  `Project ${echo(projectRef, "project-ref")} was not found among the projects you can use. Call list_projects to find the project, then call ${tool} again.`;

export type MissingEnvironment = {
  failed: "environment" | "branch";
  environment: string;
  branch?: string;
  defaulted: boolean;
  usable?: string[];
};

export const environmentUnavailable = (
  tool: string,
  { failed, environment, branch, defaulted, usable = [] }: MissingEnvironment
) => {
  if (failed === "branch") {
    const named = `${tool} could not use branch ${echo(branch ?? "", "branch-name")} of the ${environment} environment of this project:`;
    if (environment !== "preview" && environment !== "dev") {
      return `${named} it has no branches. Leave branch out.`;
    }
    const list =
      environment === "preview" ? "list_preview_branches" : "list_branches with environment: dev";
    return `${named} it does not exist for you. Pass branch (list them with ${list}).`;
  }
  const given = defaulted ? `environment was not given, so ${environment} was used, and ` : "";
  const next =
    usable.length > 0
      ? `Environments you can use here: ${usable.join(", ")}. Pass environment.`
      : "Pass environment (list them with list_environments).";
  return `${tool} could not use the ${environment} environment of this project: ${given}it does not exist for you. ${next}`;
};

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
