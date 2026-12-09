import {
  type ChatPostMessageArguments,
  type ChatPostMessageResponse,
  ErrorCode,
  type WebAPIHTTPError,
  type WebAPIPlatformError,
  type WebAPIRateLimitedError,
  type WebAPIRequestError,
} from "@slack/web-api";
import { subtle } from "crypto";
import {
  isIntegrationForService,
  type OrganizationIntegrationForService,
  OrgIntegrationRepository,
} from "~/models/orgIntegration.server";
import type { ProjectAlertWebhookProperties } from "~/models/projectAlert.server";
import { sendAlertEmail } from "~/services/email.server";
import { logger } from "~/services/logger.server";
import { decryptSecret } from "~/services/secrets/secretStore.server";
import type { EncryptionKeyring } from "~/utils/encryptionKeyring.server";
import { safeWebhookFetch, UnsafeWebhookUrlError } from "./safeWebhookFetch.server";
import { safeUrlHost } from "./safeUrlHost.server";

export class SkipRetryError extends Error {}

const deliveryFailureReasons = new WeakMap<object, string>();

function withReason(error: Error, reason: string) {
  deliveryFailureReasons.set(error, reason);
  return error;
}

function getDeliveryFailureReason(error: object): string | undefined {
  return deliveryFailureReasons.get(error);
}

const SAFE_TOKEN = /^[A-Za-z0-9_]{1,64}$/;
const SAFE_CODE = /^[A-Z][A-Z0-9_]{1,40}$/;

function safeMatch(pattern: RegExp, value: unknown) {
  return typeof value === "string" && pattern.test(value) ? value : undefined;
}

export function describeFailureReason(error: unknown) {
  if (!(error instanceof Error)) return "unknown";
  const reason = safeMatch(SAFE_TOKEN, getDeliveryFailureReason(error));
  if (reason) return reason;
  const name = safeMatch(SAFE_TOKEN, error.constructor?.name) ?? "Error";
  const cause = error.cause as { code?: unknown } | null | undefined;
  const code =
    safeMatch(SAFE_CODE, (error as { code?: unknown }).code) ??
    (typeof cause === "object" && cause !== null ? safeMatch(SAFE_CODE, cause.code) : undefined);
  return code ? `${name} ${code}` : name;
}

export function deliveryFailureAttributes(error: unknown, channel: { id: string; type: string }) {
  return {
    alert_failure_reason: describeFailureReason(error),
    alert_channel_type: channel.type,
    alert_channel_id: channel.id,
  };
}

const PERMANENT_WEBHOOK_STATUSES = [401, 403, 404, 410];

export async function findSlackIntegration(
  prisma: { organizationIntegration: { findFirst: Function } },
  params: { integrationId?: string | null; organizationId: string },
  options: { includeDeleted?: boolean } = {}
): Promise<OrganizationIntegrationForService<"SLACK"> | null> {
  const findLatest = (where: { deletedAt?: null }) =>
    prisma.organizationIntegration.findFirst({
      where: { service: "SLACK", organizationId: params.organizationId, ...where },
      orderBy: { createdAt: "desc" },
      include: { tokenReference: true },
    });

  const integration = params.integrationId
    ? await prisma.organizationIntegration.findFirst({
        where: {
          id: params.integrationId,
          service: "SLACK",
          organizationId: params.organizationId,
          ...(options.includeDeleted ? {} : { deletedAt: null }),
        },
        include: { tokenReference: true },
      })
    : ((await findLatest({ deletedAt: null })) ??
      (options.includeDeleted ? await findLatest({}) : null));

  if (!integration || !isIntegrationForService(integration, "SLACK")) {
    return null;
  }

  return integration;
}

export type SendSlackMessage = (
  integration: OrganizationIntegrationForService<"SLACK">,
  message: ChatPostMessageArguments
) => Promise<ChatPostMessageResponse>;

const sendWithBotToken: SendSlackMessage = async (integration, message) => {
  const client = await OrgIntegrationRepository.getAuthenticatedClientForIntegration(integration, {
    forceBotToken: true,
  });
  return client.chat.postMessage(message);
};

export async function postSlackMessage(
  integration: OrganizationIntegrationForService<"SLACK">,
  message: ChatPostMessageArguments,
  send: SendSlackMessage = sendWithBotToken
): Promise<ChatPostMessageResponse> {
  try {
    return await send(integration, { ...message, unfurl_links: false, unfurl_media: false });
  } catch (error) {
    throw toSlackSendError(error, { channel: message.channel, integrationId: integration.id });
  }
}

export function toSlackSendError(
  error: unknown,
  context?: { channel?: string; integrationId?: string }
): unknown {
  const logFields = { ...context, code: slackErrorCode(error) };

  if (isWebAPIRateLimitedError(error)) {
    logger.warn("[alertTransport] Slack rate limited", logFields);
    return withReason(new Error("Slack rate limited"), "rate_limited");
  }

  if (isWebAPIHTTPError(error)) {
    logger.warn("[alertTransport] Slack HTTP error", {
      ...logFields,
      statusCode: error.statusCode,
    });
    return withReason(new Error("Slack HTTP error"), "http_error");
  }

  if (isWebAPIRequestError(error)) {
    logger.warn("[alertTransport] Slack request error", logFields);
    return withReason(new Error("Slack request error"), "request_error");
  }

  if (isWebAPIPlatformError(error)) {
    logger.warn("[alertTransport] Slack platform error", {
      ...logFields,
      slackError: error.data.error,
    });

    if (error.data.error === "invalid_blocks") {
      return withReason(new SkipRetryError("Slack invalid blocks"), "invalid_blocks");
    }

    if (error.data.error === "account_inactive") {
      return withReason(new SkipRetryError("Slack account inactive"), "account_inactive");
    }

    return withReason(new Error("Slack platform error"), error.data.error);
  }

  logger.warn("[alertTransport] Failed to send slack message", {
    ...logFields,
    errorName: error instanceof Error ? error.name : typeof error,
  });
  return withSafeFields(new Error("Slack send failed"), error);
}

export function toAlertEmailError(error: unknown): Error {
  return withReason(
    withSafeFields(new Error("Failed to send alert email"), error),
    "email_provider_error"
  );
}

export async function sendAlertEmailOrThrow(
  data: Parameters<typeof sendAlertEmail>[0],
  send: (data: Parameters<typeof sendAlertEmail>[0]) => Promise<unknown> = sendAlertEmail
) {
  try {
    await send(data);
  } catch (error) {
    throw toAlertEmailError(error);
  }
}

const SAFE_FIELD = /^[A-Za-z0-9_.-]{1,64}$/;

// Keeps only the name and code of a provider error; its other fields can hold request data.
function withSafeFields(target: Error, source: unknown): Error {
  let name: unknown;
  let code: string | undefined;
  try {
    name = source instanceof Error ? source.name : undefined;
    code = slackErrorCode(source);
  } catch {
    return target;
  }
  return Object.assign(target, {
    ...(typeof name === "string" && SAFE_FIELD.test(name) ? { providerError: name } : {}),
    ...(code && SAFE_FIELD.test(code) ? { code } : {}),
  });
}

export async function deliverWebhookPayload(params: {
  url: string;
  secret: ProjectAlertWebhookProperties["secret"];
  encryptionKey: EncryptionKeyring;
  rawPayload: string;
  context?: { webhookId?: string; runId?: string };
  buildErrorMessage?: (host: string) => string;
  fetchWebhook?: typeof safeWebhookFetch;
}): Promise<Response> {
  const fetchWebhook = params.fetchWebhook ?? safeWebhookFetch;
  const secret = await decryptSecret(params.encryptionKey, params.secret);

  const key = await subtle.importKey(
    "raw",
    Buffer.from(secret, "utf-8"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await subtle.sign("HMAC", key, Buffer.from(params.rawPayload, "utf-8"));
  const signatureHex = Buffer.from(signature).toString("hex");

  const response = await fetchWebhook(params.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-trigger-signature-hmacsha256": signatureHex,
    },
    body: params.rawPayload,
    signal: AbortSignal.timeout(5000),
  }).catch((error) => {
    if (error instanceof UnsafeWebhookUrlError) {
      throw withReason(
        new SkipRetryError(
          `Refusing to deliver webhook to ${safeUrlHost(params.url)}: ${error.message}`
        ),
        "unsafe_url"
      );
    }
    if (isTimeoutError(error)) withReason(error, "timeout");
    throw error;
  });

  if (!response.ok) {
    logger.info("[alertTransport] Failed to send webhook", {
      status: response.status,
      urlHost: safeUrlHost(params.url),
      ...params.context,
    });
    const host = safeUrlHost(params.url);
    const message = params.buildErrorMessage?.(host) ?? `Failed to send alert webhook to ${host}`;

    if (PERMANENT_WEBHOOK_STATUSES.includes(response.status)) {
      throw withReason(new SkipRetryError(message), `http_${response.status}`);
    }
    throw withReason(new Error(message), `http_${response.status}`);
  }

  return response;
}

function slackErrorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

function isTimeoutError(error: unknown): error is Error {
  const named = (e: unknown) => (e as { name?: unknown } | null)?.name === "TimeoutError";
  return error instanceof Error && (named(error) || named(error.cause));
}

function isWebAPIPlatformError(error: unknown): error is WebAPIPlatformError {
  return (error as WebAPIPlatformError).code === ErrorCode.PlatformError;
}

function isWebAPIRequestError(error: unknown): error is WebAPIRequestError {
  return (error as WebAPIRequestError).code === ErrorCode.RequestError;
}

function isWebAPIHTTPError(error: unknown): error is WebAPIHTTPError {
  return (error as WebAPIHTTPError).code === ErrorCode.HTTPError;
}

function isWebAPIRateLimitedError(error: unknown): error is WebAPIRateLimitedError {
  return (error as WebAPIRateLimitedError).code === ErrorCode.RateLimitedError;
}
