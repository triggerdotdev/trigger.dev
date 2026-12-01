import { UrlElicitationRequiredError } from "@modelcontextprotocol/server";
import { randomBytes } from "node:crypto";
import { expect } from "vitest";
import type {
  McpApprovalLookup,
  McpConfirmationRecord,
  McpConfirmationStore,
} from "~/mcp/confirm/store.server";
import type {
  McpAccessDecider,
  McpConfirmationModeReader,
} from "~/mcp/gate/withMcpToolAuth.server";
import { decideMcpAccess } from "~/mcp/policy/mcpAccess.server";

// Mock module for "~/mcp/confirm/storeInstance.server":
// vi.mock("~/mcp/confirm/storeInstance.server", () => import("./helpers/mcpConfirm"));

const TTL_MS = 10 * 60 * 1000;

const state = {
  autoApprove: true,
  records: new Map<string, McpConfirmationRecord>(),
  approvals: new Map<string, string>(),
  pendingIds: new Map<string, string>(),
};

const approvalKey = (l: McpApprovalLookup) =>
  JSON.stringify([l.userId, l.tokenId, l.client, l.tool, l.argsDigest]);

const live = (record: McpConfirmationRecord | undefined) =>
  record && record.expiresAt > Date.now() ? record : undefined;

const pendingFor = (lookup: McpApprovalLookup) =>
  pending().find((r) => live(r) && approvalKey(r) === approvalKey(lookup));

const store: McpConfirmationStore = {
  async createPending(record) {
    const existing = pendingFor(record);
    if (existing?.deniedAt) return { denied: true, id: existing.id };
    const id = existing?.id ?? `mcpc_${randomBytes(24).toString("base64url")}`;
    if (!existing) {
      state.records.set(id, { ...record, id, expiresAt: Date.now() + TTL_MS });
      state.pendingIds.set(approvalKey(record), id);
    }
    return { id, url: `https://cloud.test/mcp/confirm/${id}` };
  },
  async get(id, userId) {
    const record = live(state.records.get(id));
    return record?.userId === userId ? record : null;
  },
  async approve(id, userId) {
    const record = live(state.records.get(id));
    if (!record || record.userId !== userId || record.truncated || record.deniedAt) return false;
    if (!record.approvedAt && !record.consumedAt) {
      record.approvedAt = Date.now();
      state.approvals.set(approvalKey(record), id);
    }
    return true;
  },
  async deny(id, userId) {
    const record = live(state.records.get(id));
    if (
      !record ||
      record.userId !== userId ||
      record.approvedAt ||
      record.consumedAt ||
      record.deniedAt
    )
      return false;
    record.deniedAt = Date.now();
    record.expiresAt = record.deniedAt + 60 * 1000;
    return true;
  },
  async consumeApproved(lookup) {
    if (state.autoApprove)
      return { id: "mcpc_auto", preview: "<autoApprove: no preview recorded>" };
    const key = approvalKey(lookup);
    const record = live(state.records.get(state.approvals.get(key) ?? ""));
    state.approvals.delete(key);
    if (!record?.approvedAt || record.consumedAt || record.deniedAt) return null;
    record.consumedAt = Date.now();
    return { id: record.id, preview: record.preview };
  },
  // Same as the Redis store: only the record the pending key points to.
  async closeForSkip(lookup) {
    const key = approvalKey(lookup);
    const id = state.pendingIds.get(key);
    if (!id) return null;
    const record = state.records.get(id);
    if (record?.deniedAt && live(record)) return { denied: id };
    if (
      record?.approvedAt &&
      !record.consumedAt &&
      live(record) &&
      state.approvals.get(key) === id
    ) {
      record.consumedAt = Date.now();
      state.approvals.delete(key);
      return { approved: { id, preview: record.preview } };
    }
    if (record && !record.consumedAt) state.records.delete(id);
    state.pendingIds.delete(key);
    if (state.approvals.get(key) === id) state.approvals.delete(key);
    return null;
  },
};

export const getMcpConfirmationStore = () => store;
export let mcpConfirmationErrorMode: "rpc-error" | "tool-error" = "rpc-error";
export let mcpConfirmationMode: McpConfirmationModeReader | undefined;
// The real decision: organizations without rows allow everything, as before.
export const mcpAccessDecision: McpAccessDecider = (organizationId, identity) =>
  decideMcpAccess(organizationId, identity);

/**
 * Clears records. autoApprove approves without recording a preview, so a tool that calls
 * `staleApproval` must use `autoApprove: false` plus `approveAll()`; otherwise every confirmed call is stale.
 */
export function resetConfirmations({
  autoApprove,
  mode = "rpc-error",
  confirmationMode,
}: {
  autoApprove: boolean;
  mode?: "rpc-error" | "tool-error";
  confirmationMode?: McpConfirmationModeReader;
}) {
  state.autoApprove = autoApprove;
  mcpConfirmationErrorMode = mode;
  mcpConfirmationMode = confirmationMode;
  state.records.clear();
  state.approvals.clear();
  state.pendingIds.clear();
}

export function pending(): McpConfirmationRecord[] {
  return [...state.records.values()].filter((r) => !r.approvedAt && !r.consumedAt);
}

export async function approveAll() {
  for (const record of pending()) await store.approve(record.id, record.userId);
}

/** Asserts the call was held for confirmation and returns the pending id. */
export async function expectPending(call: Promise<unknown>): Promise<string> {
  let outcome = "";
  const error = await call.then(
    (result) => {
      outcome = `resolved instead: ${JSON.stringify(result)}`;
      return null;
    },
    (e: unknown) => {
      outcome = `rejected with: ${e instanceof Error ? e.message : String(e)}`;
      return e;
    }
  );
  expect(error, outcome).toBeInstanceOf(UrlElicitationRequiredError);
  return (error as UrlElicitationRequiredError).elicitations[0]!.elicitationId as string;
}
