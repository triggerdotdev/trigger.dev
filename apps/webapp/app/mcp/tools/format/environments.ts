import { GitMeta } from "@trigger.dev/core/v3";
import { fenceUntrusted } from "../../gate/fence.server";
import { capText } from "./logFields";
import { quoteForPreview } from "./webhooks";

const STORED_CHARS = 200;
const SHORT_CODE = /^[A-Za-z0-9_-]{1,64}$/;
const ENVIRONMENT_TYPES = new Set(["PRODUCTION", "STAGING", "DEVELOPMENT", "PREVIEW"]);
const LAYOUT = /[\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]/g;
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}\u2800]|(?! )\p{Zs}/gu;
const VERSION = /^[0-9]{1,16}(\.[0-9]{1,8}){0,3}$/;

export const previewQuote = (value: string) => quoteForPreview(capText(value, STORED_CHARS));
export const agentFence = (value: string, source: string) =>
  fenceUntrusted(capText(value, STORED_CHARS), source);

export type DeploymentFacts = {
  version: string;
  shortCode: string;
  git: unknown;
};

const plainOr = (value: string, pattern: RegExp, render: (v: string) => string) =>
  pattern.test(value) ? value : render(value);

export function describeDeploymentForPreview(deployment: DeploymentFacts): string {
  const version = plainOr(deployment.version, VERSION, previewQuote);
  const shortCode = plainOr(deployment.shortCode, SHORT_CODE, previewQuote);
  const git = GitMeta.safeParse(deployment.git);
  const parts: string[] = [];
  if (git.success && git.data.commitRef)
    parts.push(`git branch ${previewQuote(git.data.commitRef)}`);
  if (git.success && git.data.commitSha) parts.push(`commit ${previewQuote(git.data.commitSha)}`);
  if (git.success && git.data.commitMessage) {
    parts.push(`message ${previewQuote(git.data.commitMessage)}`);
  }
  return `version ${version} (short code ${shortCode}${parts.length ? `, ${parts.join(", ")}` : ""})`;
}

export function describeDeploymentForAgent(deployment: DeploymentFacts): string {
  const version = plainOr(deployment.version, VERSION, (v) => agentFence(v, "deployment-version"));
  const shortCode = plainOr(deployment.shortCode, SHORT_CODE, (v) =>
    agentFence(v, "deployment-short-code")
  );
  return `version ${version} (short code ${shortCode})`;
}

export function environmentLabelForPreview(environment: {
  type: string;
  branchName: string | null;
}): string {
  if (environment.branchName) {
    const kind = environment.type === "DEVELOPMENT" ? "development" : "preview";
    return `${kind} branch ${previewQuote(environment.branchName)}`;
  }
  return ENVIRONMENT_NAMES[environment.type] ?? "this environment";
}

export type EnvironmentFacts = { type: string; slug: string; branchName: string | null };

const escapeWith = (pattern: RegExp) => (text: string) =>
  JSON.stringify(text).replace(pattern, (c) => {
    const code = c.codePointAt(0)!;
    return code > 0xffff ? `\\u{${code.toString(16)}}` : `\\u${code.toString(16).padStart(4, "0")}`;
  });

const quoteLayout = escapeWith(LAYOUT);
export const quoteFull = escapeWith(INVISIBLE);

const labelWith = (quote: (text: string) => string) => (environment: EnvironmentFacts) => {
  const type = ENVIRONMENT_TYPES.has(environment.type) ? environment.type.toLowerCase() : "unknown";
  return environment.branchName
    ? `${type} branch ${quote(environment.branchName)}`
    : `${type} (${quote(environment.slug)})`;
};

export const environmentLabel = labelWith(quoteLayout);
export const environmentTarget = labelWith(quoteFull);

export function environmentLabelForAgent(environment: {
  type: string;
  branchName: string | null;
}): string {
  if (environment.branchName) {
    const kind = environment.type === "DEVELOPMENT" ? "development" : "preview";
    return `${kind} branch ${agentFence(environment.branchName, "branch-name")}`;
  }
  return ENVIRONMENT_NAMES[environment.type] ?? "this environment";
}

const ENVIRONMENT_NAMES: Record<string, string> = {
  PRODUCTION: "the prod environment",
  STAGING: "the staging environment",
  PREVIEW: "the preview environment",
  DEVELOPMENT: "your dev environment",
};
