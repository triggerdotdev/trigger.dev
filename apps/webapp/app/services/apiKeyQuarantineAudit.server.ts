import type { AuditLogActor } from "@trigger.dev/plugins";
import type { RuntimeEnvironmentType } from "@trigger.dev/database";
import type { AuditLogs } from "~/services/auditLogs/auditLogHost.server";

/** Why a key was ended: reported as leaked, or revoked early by its owner. */
type RevokeReason = "leaked" | "manual";

/** Leaked keys are contained automatically, on a report from GitHub secret scanning. */
export const LEAK_RESPONDER: AuditLogActor = { type: "system", id: null };

export type AuditedApiKey = {
  kind: "root_api_key" | "additional_api_key";
  /** A root key's environment (it has no row of its own), otherwise the key's row. */
  id: string;
  name: string | null;
  last4: string;
  environment: {
    id: string;
    type: RuntimeEnvironmentType;
    organizationId: string;
    projectId: string;
  };
};

type ApiKeyQuarantineEvent =
  | { action: "api_key.quarantined"; reason: "leaked"; expiresAt: Date }
  | { action: "api_key.revoked"; reason: RevokeReason };

/** Where quarantine events go: the app's audit logs, or one a test builds. */
export type AuditRecorder = Pick<AuditLogs, "record">;

/**
 * Records a quarantine change after it commits. `actor` overrides the request's actor, which is
 * the right one only when a user made the change. The system actor brings its own source: the
 * billing service's admin request has none, and an event without one is dropped.
 */
export function recordApiKeyQuarantineEvent(
  recorder: AuditRecorder,
  key: AuditedApiKey,
  event: ApiKeyQuarantineEvent,
  actor?: AuditLogActor
): void {
  recorder.record({
    category: "credentials",
    action: event.action,
    organizationId: key.environment.organizationId,
    projectId: key.environment.projectId,
    environmentId: key.environment.id,
    environmentType: key.environment.type,
    target: { type: key.kind, id: key.id, name: key.name },
    // Indexed, so searching the audit log by the leaked key's last four finds these events.
    keyLast4s: [key.last4],
    changes: {
      last4: key.last4,
      ...("reason" in event ? { reason: event.reason } : {}),
      ...("expiresAt" in event ? { expiresAt: event.expiresAt.toISOString() } : {}),
    },
    actor,
    source: actor?.type === "system" ? "system" : undefined,
  });
}

export function rootApiKeyForAudit(
  apiKey: string,
  environment: AuditedApiKey["environment"]
): AuditedApiKey {
  return {
    kind: "root_api_key",
    id: environment.id,
    name: null,
    last4: apiKey.slice(-4),
    environment,
  };
}
