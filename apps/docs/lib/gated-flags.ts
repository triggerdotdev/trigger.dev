// The feature flags a docs page or section may be gated on. The dashboard's copy is `DOCS_FLAGS` in
// apps/webapp/app/services/docsReader.server.ts, the only flags it ever reports to the docs;
// lib/gated.test.ts keeps the two lists equal. Node built-ins only: build scripts load this file.
export const DOCS_FLAGS = [
  "hasDocsPanel",
  "bufferedTasks",
  "agentVault",
  "sandboxTasks",
  "namedMachines",
] as const;

export type DocsFlag = (typeof DOCS_FLAGS)[number];

export const isDocsFlag = (flag: unknown): flag is DocsFlag =>
  (DOCS_FLAGS as readonly unknown[]).includes(flag);
