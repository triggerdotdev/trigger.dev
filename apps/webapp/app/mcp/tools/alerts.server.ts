import {
  GROUP_CAPABILITY_KEY,
  listCapabilities,
  type NotifierRef,
} from "@internal/alert-contracts";
import { setTimeout as sleep } from "node:timers/promises";
import { prisma } from "~/db.server";
import { randomUUID } from "node:crypto";
import { env } from "~/env.server";
import { logger } from "~/services/logger.server";
import { alertReadingLimiter } from "~/services/queryConcurrencyLimiter.server";
import type { RedisConcurrencyLimiter } from "~/services/redisConcurrencyLimiter.server";
import { AlertChannelListPresenter } from "~/presenters/v3/AlertChannelListPresenter.server";
import {
  AlertDetailPresenter,
  alertDetailName,
  readingFor,
} from "~/presenters/v3/AlertDetailPresenter.server";
import {
  canUseMonitoringAlerts,
  findMonitoringAlertsProject,
} from "~/services/monitoringAlertsApi.server";
import { alertDisplayName } from "~/v3/services/alerts/alertDisplayName";
import {
  getCurrentReading,
  type GetCurrentReadingDeps,
} from "~/v3/services/alerts/engine/currentReading.server";
import {
  createProductionEvaluateBinding,
  createQueryRowRunner,
} from "~/v3/services/alerts/engine/productionEvaluateBinding.server";
import { retryOnConcurrency } from "~/v3/services/alerts/healthQuerySeries.server";
import { offeredCapabilities } from "~/v3/services/alerts/offeredCapabilities.server";
import {
  getAlert,
  getAlertsByIds,
  listAlertEvents,
  type Alert,
  listAlerts,
  listDeliveriesForEvents,
  listLatestDeliveriesForNotifiers,
} from "~/v3/services/alerts/storage/alertStore.server";
import type { McpToolDefinition } from "../registry.server";
import { defineReadTool, resolveToolEnvironment, textResult } from "./define.server";
import {
  DELIVERY_FETCH_LIMIT,
  MAX_ALERT_CHANNELS,
  MAX_ALERT_EVENTS,
  MAX_ALERT_MEMBERS,
  RECENT_DELIVERY_DAYS,
  RECENT_DELIVERY_EVENTS,
  alertError,
  formatAlertChannelLine,
  formatAlertDetail,
  formatAlertLine,
  formatAlertList,
  formatCapabilityLine,
  formatCurrentReading,
  formatDeliveries,
} from "./format/alerts";
import {
  GetAlertDetailsInput,
  ListAlertCapabilitiesInput,
  ListAlertChannelsInput,
  ListAlertsInput,
} from "./schemas/alerts";

const LIST_ALERTS_LIMIT = 200;

const NOT_ENABLED = "Monitoring alerts are not enabled for this project";

const READING_BUDGET_MS = 5_000;

export type AlertsToolsDeps = { reading: GetCurrentReadingDeps; readingBudgetMs: number };

type SlotLimiter = Pick<RedisConcurrencyLimiter, "acquire" | "release">;

/** Readings share the alerts query lane with the engine, so all of them together take at most half of it. */
export function createReadingAdmission(limiter: SlotLimiter, laneLimit: number) {
  const keyLimit = Math.floor(laneLimit / 2);
  return async (alert: Alert) => {
    if (alert.capabilityKey === GROUP_CAPABILITY_KEY) return () => {};
    if (keyLimit < 1) return undefined;
    const key = `alerts-reading:${alert.projectId}`;
    const requestId = randomUUID();
    const slot = await limiter.acquire({
      key,
      requestId,
      keyLimit,
      globalLimit: Number.MAX_SAFE_INTEGER,
    });
    return slot.success ? () => limiter.release({ key, requestId }) : undefined;
  };
}

function timeout(ms: number) {
  const controller = new AbortController();
  const promise = sleep(ms, undefined, { signal: controller.signal }).catch(() => undefined);
  return { promise, cancel: () => controller.abort() };
}

// Undefined on failure, past the budget or with no free slot.
async function liveReading(alert: Alert, deps: AlertsToolsDeps) {
  const budget = timeout(deps.readingBudgetMs);
  const reading = await Promise.race([
    getCurrentReading(alert, deps.reading).catch(() => undefined),
    budget.promise,
  ]);
  budget.cancel();
  return reading?.status === "available" ? reading : undefined;
}

const hasReading = (alert: Alert) =>
  alert.lifecycle === "active" && (alert.condition as { kind?: string }).kind !== "occurrence";

export const createAlertsTools = (deps: AlertsToolsDeps): McpToolDefinition[] => [
  defineReadTool({
    name: "list_alert_capabilities",
    title: "List Alert Capabilities",
    description:
      "List what a monitoring alert can watch for a project — queues, runs and health signals. Health capabilities expose tunable params (e.g. thresholds) with defaults, surfaced on each capability. Use this before create_alert to find a valid capabilityKey and its allowed condition shape.",
    shape: ListAlertCapabilitiesInput.shape,
    auth: { action: "read", subject: "alerts" },
    run: async (input, { identity }) => {
      const project = await findMonitoringAlertsProject(input.projectRef!, identity.userId);
      if (!project) return alertError("Project not found");
      if (!(await canUseMonitoringAlerts(project, identity.userId))) {
        return alertError(NOT_ENABLED);
      }

      const capabilities = offeredCapabilities(
        listCapabilities({ area: input.area, surface: "mcp" })
      ).map(({ binding, ...capability }) => ({ ...capability, params: binding?.params }));

      return textResult(
        capabilities.length > 0
          ? capabilities.map(formatCapabilityLine).join("\n")
          : "No monitoring alert capabilities found."
      );
    },
  }),
  defineReadTool({
    name: "list_alerts",
    title: "List Monitoring Alerts",
    description:
      "List monitoring alerts for a project and environment, optionally filtered by lifecycle (active/completed/expired/stopped) or attention (clear/needs_attention).",
    shape: ListAlertsInput.shape,
    auth: { action: "read", subject: "alerts" },
    run: async (input, ctx) => {
      const project = await findMonitoringAlertsProject(input.projectRef!, ctx.identity.userId);
      if (!project) return alertError("Project not found");
      if (!(await canUseMonitoringAlerts(project, ctx.identity.userId))) {
        return alertError(NOT_ENABLED);
      }

      const environment = await resolveToolEnvironment(ctx);
      if (!environment) return alertError("Not authorized");

      const alerts = await listAlerts(prisma, {
        environmentId: environment.id,
        projectId: project.id,
        lifecycle: input.lifecycle,
        attention: input.attention,
        limit: LIST_ALERTS_LIMIT,
      });

      return textResult(
        formatAlertList(
          alerts.map((a) => formatAlertLine({ ...a, name: alertDisplayName(a) })),
          LIST_ALERTS_LIMIT
        )
      );
    },
  }),
  defineReadTool({
    name: "get_alert_details",
    title: "Get Monitoring Alert Details",
    description:
      "Get one monitoring alert: status, condition, the current reading of the monitored value, scope, notifiers, expiry, its recent activity with the delivery state of each notification and, for a group alert, its members.",
    shape: GetAlertDetailsInput.shape,
    auth: { action: "read", subject: "alerts" },
    run: async (input, ctx) => {
      const project = await findMonitoringAlertsProject(input.projectRef!, ctx.identity.userId);
      if (!project) return alertError("Project not found");
      if (!(await canUseMonitoringAlerts(project, ctx.identity.userId))) {
        return alertError(NOT_ENABLED);
      }

      const environment = await resolveToolEnvironment(ctx);
      if (!environment) return alertError("Not authorized");

      const where = { id: input.alertId, projectId: project.id, environmentId: environment.id };
      const rawAlert = await getAlert(prisma, where);
      if (!rawAlert) return alertError("Alert not found");
      const pendingReading = hasReading(rawAlert) ? liveReading(rawAlert, deps) : undefined;
      const presented = await new AlertDetailPresenter().call({
        ...where,
        skipCurrentReading: true,
      });
      if (!presented) return alertError("Alert not found");
      const reading = pendingReading && (await pendingReading);
      const alert = {
        ...presented,
        currentReadingLine:
          pendingReading &&
          formatCurrentReading(
            reading && {
              observedAt: reading.observedAt,
              outcome: reading.result.outcome,
              reading: readingFor(reading, presented.kind, presented.windowSec),
            },
            presented
          ),
        chatNotifierCount: (rawAlert.notifiers as NotifierRef[]).filter((n) => n.type === "chat")
          .length,
      };

      const events = await listAlertEvents(prisma, rawAlert.id, { limit: MAX_ALERT_EVENTS });
      const rows = await listDeliveriesForEvents(prisma, events, { take: DELIVERY_FETCH_LIMIT });
      const deliveries = formatDeliveries(
        events,
        rows,
        alert.notifiers,
        rows.length === DELIVERY_FETCH_LIMIT
      ).join("\n");

      if (rawAlert.capabilityKey !== GROUP_CAPABILITY_KEY) {
        return textResult(`${formatAlertDetail(alert)}\n${deliveries}`);
      }
      const memberIds = (rawAlert.condition as { memberAlertIds?: string[] }).memberAlertIds ?? [];
      const members = await getAlertsByIds(prisma, {
        ids: memberIds.slice(0, MAX_ALERT_MEMBERS),
        projectId: project.id,
        environmentId: environment.id,
      });
      const detail = formatAlertDetail(alert, {
        total: memberIds.length,
        members: members.map((member) => ({ id: member.id, name: alertDetailName(member) })),
      });
      return textResult(`${detail}\n${deliveries}`);
    },
  }),
  defineReadTool({
    name: "list_alert_channels",
    title: "List Alert Channels",
    description:
      "List the project's alert channels that can deliver for an environment: channelId, friendlyId, name, type, whether it is enabled, the alert and environment types it takes, its target (email address, Slack channel, or webhook host), and its latest monitoring alert delivery in recent activity. Pass the channelId (not the friendlyId) as a channel notifier, e.g. { type: 'channel', channelId }.",
    shape: ListAlertChannelsInput.shape,
    auth: { action: "read", subject: "alerts" },
    run: async (input, ctx) => {
      const project = await findMonitoringAlertsProject(input.projectRef!, ctx.identity.userId);
      if (!project) return alertError("Project not found");
      if (!(await canUseMonitoringAlerts(project, ctx.identity.userId))) {
        return alertError(NOT_ENABLED);
      }

      const environment = await resolveToolEnvironment(ctx);
      if (!environment) return alertError("Not authorized");

      const { alertChannels } = await new AlertChannelListPresenter().call(
        project.id,
        environment.type
      );
      if (alertChannels.length === 0) return textResult("No alert channels found.");

      const page = alertChannels.slice(0, MAX_ALERT_CHANNELS);
      const now = Date.now();
      const deliveries = await listLatestDeliveriesForNotifiers(prisma, {
        projectId: project.id,
        environmentId: environment.id,
        notifierIds: page.map((channel) => `channel:${channel.id}`),
        since: new Date(now - RECENT_DELIVERY_DAYS * 24 * 60 * 60 * 1000),
        until: new Date(now),
        eventLimit: RECENT_DELIVERY_EVENTS,
      }).catch((error) => {
        logger.warn("MCP alert channel deliveries could not be read", {
          projectId: project.id,
          error: error instanceof Error ? error.message : String(error),
        });
        return undefined;
      });
      const latest = new Map(deliveries?.map((d) => [d.notifierId, d]));
      const lines = page.map((channel) =>
        formatAlertChannelLine(
          channel,
          deliveries ? latest.get(`channel:${channel.id}`) : "unreadable"
        )
      );
      if (alertChannels.length > MAX_ALERT_CHANNELS) {
        lines.push(`Showing ${MAX_ALERT_CHANNELS} of ${alertChannels.length} channels.`);
      }
      return textResult(lines.join("\n"));
    },
  }),
];

export const alertsTools = createAlertsTools({
  reading: {
    evaluateBinding: createProductionEvaluateBinding({
      queryRowRunner: retryOnConcurrency(createQueryRowRunner(undefined, { lane: "alerts" })),
    }),
    admit: createReadingAdmission(alertReadingLimiter, env.ALERTS_QUERY_CONCURRENCY_LIMIT),
  },
  readingBudgetMs: READING_BUDGET_MS,
});
