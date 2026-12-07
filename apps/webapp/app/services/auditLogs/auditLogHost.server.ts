import type {
  AuditLogContext,
  AuditLogController,
  AuditLogCredentialFingerprintInput,
  AuditLogCredentialRevokedInput,
  AuditLogEventPage,
  AuditLogEventQuery,
  AuditLogEventSummary,
  AuditLogEventSummaryQuery,
  AuditLogInput,
  AuditLogListedEvent,
} from "@trigger.dev/plugins";
import { logger } from "~/services/logger.server";
import type { KnownOrganizationFlags } from "./auditRecordingFlag.server";

export type AuditLogs = {
  /**
   * Never throws and never blocks the request. For a change, call it after the change commits,
   * never inside a transaction callback, so a rolled-back change records nothing.
   */
  record(input: AuditLogInput): void;
  /**
   * `record` for an event that needs reads to describe it, e.g. role names, so the change doesn't
   * wait for them. The request context and time are taken now; `build` runs in the background,
   * only while recording is on, and returning null records nothing. The built event's org decides
   * whether it is recorded. Pass `organizationId` when the event's org is known before `build`
   * runs: for an org that doesn't record, `build` and its reads are then skipped. Never throws: a
   * failing `build` is logged. `flush` waits for it.
   */
  recordLater(
    build: () => Promise<AuditLogInput | null>,
    options?: { organizationId?: string | null }
  ): void;
  /**
   * Whether `record` may store events now, for some org: the env switch only. Check it before work
   * done only to build an event, e.g. reading the previous value, so it costs nothing while
   * recording is off. The org's flag is checked later, so the work can still record nothing. True
   * without the plugin when the switch is on: `record` is then a no-op anyway. When the org is
   * known, `isRecordingEnabledFor` also skips the work for orgs that don't record.
   */
  isRecordingEnabled(): boolean;
  /**
   * Whether `record` stores this org's events now: the env switch, then the org's flag (cached
   * per org). Check it before costly work done only to build an event, so orgs that don't record
   * skip it while only some orgs do. A caller that has already read the org's `featureFlags`
   * passes them as `known`, so an uncached check doesn't read the org again. False when the lookup
   * fails. Never throws.
   */
  isRecordingEnabledFor(
    organizationId: string | null,
    known?: KnownOrganizationFlags
  ): Promise<boolean>;
  /**
   * Resolves when every recorded event, revocation and grace update has been handled. For tests
   * and shutdown.
   */
  flush(): Promise<void>;
  /**
   * Whether fingerprint calls reach the plugin, i.e. it is installed. With REQUIRE_PLUGINS=1, a
   * plugin that failed to load throws the same generic error as `saveCredentialFingerprint`;
   * without it, a plugin that failed to load counts as not installed.
   */
  isFingerprintingEnabled(): Promise<boolean>;
  /**
   * Call before the change that creates the credential commits, and let it fail the change when
   * it throws. Throws a generic error that says nothing about auditing, safe to show customers;
   * the plugin's error is logged. Null
   * without the plugin. Ignores the recording flag.
   */
  saveCredentialFingerprint(
    input: AuditLogCredentialFingerprintInput
  ): Promise<{ fingerprintId: string } | null>;
  /**
   * `saveCredentialFingerprint` for many credentials, in as few writes as the plugin allows, and
   * throws the same generic error. A plugin without the batch method gets one save at a time, so a
   * failure can leave some saved: harmless, as with any save for a change that then fails. A no-op
   * without the plugin.
   */
  saveCredentialFingerprints(inputs: AuditLogCredentialFingerprintInput[]): Promise<void>;
  /**
   * Call after the revocation commits. Never throws and never blocks the request; `flush` waits
   * for it. Ignores the recording flag.
   *
   * `saveFirst` fingerprints are saved, in order, before the mark: e.g. a revoked key that may
   * predate fingerprints, which a mark alone would miss. Saving a hash that already has a
   * fingerprint changes nothing. A failed save is logged and the mark still runs.
   */
  markCredentialRevoked(
    input: AuditLogCredentialRevokedInput,
    options?: { saveFirst?: AuditLogCredentialFingerprintInput[] }
  ): void;
  /**
   * `markCredentialRevoked` for many credentials, as one background job: `saveFirst` is saved in
   * one go, then every mark. A plugin without the batch methods gets one call at a time, never all
   * at once.
   */
  markCredentialsRevoked(
    inputs: AuditLogCredentialRevokedInput[],
    options?: { saveFirst?: AuditLogCredentialFingerprintInput[] }
  ): void;
  /**
   * Call after the grace period change commits. Never throws and never blocks the request;
   * `flush` waits for it. Ignores the recording flag.
   */
  updateCredentialGrace(hash: string, graceUntil: Date | null): void;
  /** Null without the plugin or when the lookup fails. Never throws. */
  findCredentialFingerprint(hash: string): Promise<{ fingerprintId: string } | null>;
  /** No events without the plugin. */
  listEvents(query: AuditLogEventQuery): Promise<AuditLogEventPage>;
  /**
   * What the events `listEvents` returns for the same filters add up to. Null without the plugin,
   * or when it can't summarize. The plugin leaves out every IP the list hides, staff's included:
   * a count can't be filtered here.
   */
  summarizeEvents(query: AuditLogEventSummaryQuery): Promise<AuditLogEventSummary | null>;
};

const NO_EVENTS: AuditLogEventPage = { events: [], nextCursor: null };

/** Fingerprint failures can reach customers, so the error says nothing about auditing. */
const CUSTOMER_SAFE_ERROR = "Something went wrong. Please try again.";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Records per background batch write: a failure loses at most this many. */
const BACKGROUND_BATCH_SIZE = 1_000;

function chunks<T>(items: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let start = 0; start < items.length; start += size) {
    result.push(items.slice(start, start + size));
  }
  return result;
}

/** One batch save when the plugin has it, else one save at a time: never all at once. */
async function saveFingerprints(
  controller: AuditLogController,
  inputs: AuditLogCredentialFingerprintInput[]
): Promise<void> {
  if (inputs.length === 0) return;
  if (controller.saveCredentialFingerprints) {
    await controller.saveCredentialFingerprints(inputs);
    return;
  }
  for (const input of inputs) {
    await controller.saveCredentialFingerprint(input);
  }
}

/**
 * Copies only the fields customers may see. The plugin's rows can carry more than the type says,
 * e.g. staff identity or fingerprint ids, and those must never reach a customer.
 */
function toListedEvent(event: AuditLogListedEvent): AuditLogListedEvent {
  const { endpoint, origin } = event;
  // Trigger.dev staff acted: their IP, user agent and credential stay internal.
  const byStaff = event.actor.type === "support" || event.source === "staff";
  // A platform-minted key (a build's deploy key, Vercel promote, preview archive): its IP and key
  // are our infrastructure's, so they stay internal too.
  const infraActed = event.actor.type === "trigger_infra";
  const credential = byStaff || infraActed ? null : event.credential;
  return {
    category: event.category,
    action: event.action,
    id: event.id,
    occurredAt: event.occurredAt,
    organizationId: event.organizationId,
    projectId: event.projectId,
    environmentId: event.environmentId,
    environmentType: event.environmentType,
    target: { type: event.target.type, id: event.target.id, name: event.target.name },
    // Which staff member acted as Trigger.dev support stays internal, whatever the plugin stored.
    actor: { type: event.actor.type, id: event.actor.type === "support" ? null : event.actor.id },
    credential: credential
      ? { kind: credential.kind, id: credential.id, last4: credential.last4 }
      : null,
    source: event.source,
    endpoint:
      endpoint && !byStaff && !infraActed
        ? {
            ip: endpoint.ip,
            userAgent: endpoint.userAgent,
            location:
              endpoint.ip !== null && endpoint.location
                ? {
                    countryCode: endpoint.location.countryCode,
                    asn: endpoint.location.asn,
                    asName: endpoint.location.asName,
                  }
                : null,
          }
        : null,
    origin: origin ? { deploymentId: origin.deploymentId } : null,
    requestId: event.requestId,
    changes: event.changes,
  } as AuditLogListedEvent;
}

/** Copies only the summary's fields, like `toListedEvent`. */
function toEventSummary(summary: AuditLogEventSummary): AuditLogEventSummary {
  return {
    eventCount: summary.eventCount,
    firstSeenAt: summary.firstSeenAt,
    lastSeenAt: summary.lastSeenAt,
    ipCount: summary.ipCount,
    countryCodes: [...summary.countryCodes],
    countryCount: summary.countryCount,
    recentIps: summary.recentIps.map(({ ip, lastSeenAt, location }) => ({
      ip,
      lastSeenAt,
      location: location
        ? { countryCode: location.countryCode, asn: location.asn, asName: location.asName }
        : null,
    })),
    approximate: summary.approximate,
  };
}

/**
 * No-op when the plugin is missing. Recording stops when the recording switch is off, and skips
 * orgs without the recording flag; fingerprint calls reach the plugin whenever it is installed.
 */
export function createAuditLogs(options: {
  controller: () => Promise<AuditLogController | null>;
  isRecordingEnabled: () => boolean;
  /**
   * The per-org gate, checked in the background after `isRecordingEnabled`. `known` is the org's
   * `featureFlags` when the caller already read them. Never throws.
   */
  isRecordingEnabledFor: (
    organizationId: string | null,
    known?: KnownOrganizationFlags
  ) => Promise<boolean>;
  /**
   * Called synchronously inside the request, so read request state there. Returns how to finish
   * the context, which is called only for an event that has passed the recording gates and may
   * resolve later, e.g. to wait for the credential's fingerprint lookup: that lookup then runs only
   * for events that are recorded.
   */
  captureContext: (occurredAt: Date) => () => AuditLogContext | Promise<AuditLogContext>;
  /** Called with an event's context once it has passed the recording gates, before it's recorded. */
  onRecord?: (context: AuditLogContext) => void;
}): AuditLogs {
  const pending = new Set<Promise<void>>();

  /** Runs `work` without blocking the caller; failures are logged, and `flush` waits for it. */
  function inBackground(work: () => Promise<void>, failure: string, details: object = {}): void {
    const tracked = Promise.resolve()
      .then(work)
      .catch((error) => {
        logger.error(failure, { ...details, error: errorMessage(error) });
      })
      .finally(() => pending.delete(tracked));
    pending.add(tracked);
  }

  async function recordWithController(
    input: AuditLogInput,
    finishContext: () => Promise<AuditLogContext>
  ): Promise<void> {
    if (!(await options.isRecordingEnabledFor(input.organizationId ?? null))) return;

    const controller = await options.controller();
    if (!controller) return;

    const resolved = await finishContext();
    options.onRecord?.(resolved);
    await controller.record(input, resolved);
  }

  /**
   * The request context, read now because it lives in the request, and finished only when an
   * event is recorded. Once finished, its result is shared.
   */
  function captureContext(): () => Promise<AuditLogContext> {
    let finish: () => AuditLogContext | Promise<AuditLogContext>;
    try {
      finish = options.captureContext(new Date());
    } catch (error) {
      return () => Promise.reject(error);
    }
    let finished: Promise<AuditLogContext> | undefined;
    // `then`, so a finish that throws rejects instead.
    return () => (finished ??= Promise.resolve().then(finish));
  }

  return {
    record(input) {
      if (!options.isRecordingEnabled()) return;

      const finishContext = captureContext();
      inBackground(
        () => recordWithController(input, finishContext),
        "Audit logs: failed to record event",
        {
          action: input.action,
        }
      );
    },

    recordLater(build, named) {
      if (!options.isRecordingEnabled()) return;

      const organizationId = named?.organizationId;
      const finishContext = captureContext();
      inBackground(async () => {
        // Saves the build for an org that doesn't record. The built event is still checked when
        // it's recorded: the answer can change while the build reads, e.g. recording turned off.
        if (
          organizationId !== undefined &&
          !(await options.isRecordingEnabledFor(organizationId))
        ) {
          return;
        }
        const input = await build();
        if (input) await recordWithController(input, finishContext);
      }, "Audit logs: failed to record event");
    },

    isRecordingEnabled() {
      return options.isRecordingEnabled();
    },

    async isRecordingEnabledFor(organizationId, known) {
      if (!options.isRecordingEnabled()) return false;
      try {
        return await options.isRecordingEnabledFor(organizationId, known);
      } catch (error) {
        logger.error("Audit logs: failed to check the recording flag", {
          organizationId,
          error: errorMessage(error),
        });
        return false;
      }
    },

    async flush() {
      while (pending.size > 0) {
        await Promise.allSettled([...pending]);
      }
      try {
        await (await options.controller())?.flush();
      } catch (error) {
        logger.error("Audit logs: flush failed", { error: errorMessage(error) });
      }
    },

    async isFingerprintingEnabled() {
      try {
        return (await options.controller()) !== null;
      } catch (error) {
        logger.error("Audit logs: plugin failed to load", { error: errorMessage(error) });
        throw new Error(CUSTOMER_SAFE_ERROR);
      }
    },

    async saveCredentialFingerprint(input) {
      try {
        const controller = await options.controller();
        if (!controller) return null;

        return await controller.saveCredentialFingerprint(input);
      } catch (error) {
        logger.error("Audit logs: failed to save credential fingerprint", {
          kind: input.kind,
          error: errorMessage(error),
        });
        throw new Error(CUSTOMER_SAFE_ERROR);
      }
    },

    async saveCredentialFingerprints(inputs) {
      if (inputs.length === 0) return;
      try {
        const controller = await options.controller();
        if (!controller) return;

        await saveFingerprints(controller, inputs);
      } catch (error) {
        logger.error("Audit logs: failed to save credential fingerprints", {
          count: inputs.length,
          error: errorMessage(error),
        });
        throw new Error(CUSTOMER_SAFE_ERROR);
      }
    },

    markCredentialsRevoked(inputs, { saveFirst = [] } = {}) {
      if (inputs.length === 0 && saveFirst.length === 0) return;
      inBackground(
        async () => {
          const controller = await options.controller();
          if (!controller) return;

          // Each chunk is written and fails on its own, so one failure costs that chunk's
          // records, not every one.
          // Without the batch method, each save fails on its own, so one failure doesn't skip
          // the rest of its chunk.
          const saveBatches = controller.saveCredentialFingerprints
            ? chunks(saveFirst, BACKGROUND_BATCH_SIZE)
            : saveFirst.map((input) => [input]);
          for (const batch of saveBatches) {
            try {
              await saveFingerprints(controller, batch);
            } catch (error) {
              logger.error("Audit logs: failed to save credential fingerprints", {
                count: batch.length,
                error: errorMessage(error),
              });
            }
          }
          let failedMarks = 0;
          let lastError: unknown;
          for (const chunk of chunks(inputs, BACKGROUND_BATCH_SIZE)) {
            const batches = controller.markCredentialsRevoked
              ? [chunk]
              : chunk.map((input) => [input]);
            for (const batch of batches) {
              try {
                if (controller.markCredentialsRevoked) {
                  await controller.markCredentialsRevoked(batch);
                } else {
                  await controller.markCredentialRevoked(batch[0]);
                }
              } catch (error) {
                failedMarks += batch.length;
                lastError = error;
              }
            }
          }
          if (failedMarks > 0) {
            throw new Error(`${failedMarks} marks failed: ${errorMessage(lastError)}`);
          }
        },
        "Audit logs: failed to mark credentials revoked",
        { count: inputs.length, reasons: [...new Set(inputs.map((input) => input.reason))] }
      );
    },

    markCredentialRevoked(input, { saveFirst = [] } = {}) {
      inBackground(
        async () => {
          const controller = await options.controller();
          if (!controller) return;

          for (const fingerprint of saveFirst) {
            try {
              await controller.saveCredentialFingerprint(fingerprint);
            } catch (error) {
              logger.error("Audit logs: failed to save credential fingerprint", {
                kind: fingerprint.kind,
                error: errorMessage(error),
              });
            }
          }
          await controller.markCredentialRevoked(input);
        },
        "Audit logs: failed to mark credential revoked",
        { reason: input.reason }
      );
    },

    updateCredentialGrace(hash, graceUntil) {
      inBackground(async () => {
        await (await options.controller())?.updateCredentialGrace(hash, graceUntil);
      }, "Audit logs: failed to update credential grace period");
    },

    async findCredentialFingerprint(hash) {
      try {
        return (await (await options.controller())?.findCredentialFingerprint(hash)) ?? null;
      } catch (error) {
        logger.error("Audit logs: credential fingerprint lookup failed", {
          error: errorMessage(error),
        });
        return null;
      }
    },

    async listEvents(query) {
      const controller = await options.controller();
      if (!controller) return NO_EVENTS;

      const page = await controller.listEvents(query);
      return {
        events: page.events
          .filter((event) => (event.category as string) !== "auth")
          .map(toListedEvent),
        nextCursor: page.nextCursor,
      };
    },

    async summarizeEvents(query) {
      const controller = await options.controller();
      if (!controller?.summarizeEvents) return null;

      return toEventSummary(await controller.summarizeEvents(query));
    },
  };
}
