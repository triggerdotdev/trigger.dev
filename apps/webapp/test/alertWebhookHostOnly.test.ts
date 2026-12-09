import http from "node:http";
import https from "node:https";
import { HttpInstrumentation } from "@opentelemetry/instrumentation-http";
import type { AddressInfo } from "node:net";
import { postgresTest } from "@internal/testcontainers";
import { WebClient } from "@slack/web-api";
import { startSpan } from "@internal/tracing";
import { Logger, redact } from "@trigger.dev/core/logger";
import type { PrismaClient } from "@trigger.dev/database";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encryptSecret } from "~/services/secrets/secretStore.server";
import { resolveEncryptionKeyring } from "~/utils/encryptionKeyring.server";
import { EmailError } from "emails/src/transports/index";
import {
  deliverWebhookPayload,
  SkipRetryError,
  toAlertEmailError,
  toSlackSendError,
} from "~/v3/services/alerts/alertTransport.server";
import { DeliverAlertService } from "~/v3/services/alerts/deliverAlert.server";
import { DeliverErrorGroupAlertService } from "~/v3/services/alerts/deliverErrorGroupAlert.server";
import {
  nextRedirectUrl,
  safeWebhookFetch,
  UnsafeWebhookUrlError,
} from "~/v3/services/alerts/safeWebhookFetch.server";
import { createInMemoryTracing } from "./utils/tracing";

vi.setConfig({ testTimeout: 60_000 });

const MARKERS = ["MARKERUSER", "MARKERPATH", "MARKERQUERY"];
const HOST = "hooks.customer.example";

function markerUrl(host = HOST) {
  return `https://user:${MARKERS[0]}@${host}/hook/${MARKERS[1]}?token=${MARKERS[2]}`;
}

function expectNoMarkers(value: unknown) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  for (const marker of MARKERS) expect(text).not.toContain(marker);
}

let logs: unknown[] = [];
let previousOnLog: typeof Logger.onLog;

beforeEach(() => {
  logs = [];
  previousOnLog = Logger.onLog;
  Logger.onLog = (log) => logs.push(log);
});

afterEach(() => {
  Logger.onLog = previousOnLog;
});

// What the Sentry hook in logger.server.ts sends: the message and stack, plus redacted args.
function sentryForm(error: Error) {
  return JSON.stringify({ message: error.message, stack: error.stack, extra: redact({ error }) });
}

function caught(fn: () => unknown) {
  try {
    fn();
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected a throw");
}

function spansOf(exporter: ReturnType<typeof createInMemoryTracing>["exporter"]) {
  return exporter.getFinishedSpans().map((span) => ({
    attributes: span.attributes,
    events: span.events,
    status: span.status,
  }));
}

describe("webhook redirect errors", () => {
  it.each([
    ["redirect limit", markerUrl(), 1, 1],
    ["refused redirect", markerUrl("127.0.0.1"), 0, 5],
  ])("%s keeps only hosts in the error and logs", (_, location, hop, limit) => {
    const error = caught(() => nextRedirectUrl(markerUrl(), location, hop, limit));

    expect(error).toBeInstanceOf(UnsafeWebhookUrlError);
    expectNoMarkers(sentryForm(error));
    expectNoMarkers(logs);
  });

  it("an invalid redirect location throws a TypeError without the URLs", () => {
    const error = caught(() => nextRedirectUrl(markerUrl(), `http://[${MARKERS[1]}`, 0, 5));

    expect(error).toBeInstanceOf(TypeError);
    expectNoMarkers(sentryForm(error));
  });

  it("the transport re-throws an unsafe URL as SkipRetryError with hosts and the reason", async () => {
    const keyring = resolveEncryptionKeyring(undefined, "0123456789abcdef0123456789abcdef");
    const error = await deliverWebhookPayload({
      url: markerUrl(),
      secret: await encryptSecret(keyring, "whsec_test"),
      encryptionKey: keyring,
      rawPayload: "{}",
      fetchWebhook: async (url) => {
        nextRedirectUrl(url, markerUrl(), 5, 5);
        return new Response(null);
      },
    }).catch((e) => e);

    expect(error).toBeInstanceOf(SkipRetryError);
    expect(error.message).toContain("exceeded redirect limit");
    expectNoMarkers(error.message);
  });
});

async function seedProject(prisma: PrismaClient) {
  const slug = `s${Math.random().toString(36).slice(2, 10)}`;
  const organization = await prisma.organization.create({ data: { title: slug, slug } });
  const project = await prisma.project.create({
    data: { name: slug, slug, organizationId: organization.id, externalRef: slug },
  });
  const environment = await prisma.runtimeEnvironment.create({
    data: {
      slug,
      type: "PRODUCTION",
      projectId: project.id,
      organizationId: organization.id,
      apiKey: slug,
      pkApiKey: slug,
      shortcode: slug,
    },
  });
  return { slug, organization, project, environment };
}

function errorGroupPayload(
  channelId: string,
  projectId: string,
  environment: { id: string; slug: string },
  errorMessage = "boom"
) {
  return {
    channelId,
    projectId,
    classification: "new_issue" as const,
    error: {
      fingerprint: "fp_1",
      environmentId: environment.id,
      environmentSlug: environment.slug,
      environmentName: "Production",
      taskIdentifier: "my-task",
      errorType: "Error",
      errorMessage,
      sampleStackTrace: "",
      firstSeen: Date.now().toString(),
      lastSeen: Date.now().toString(),
      occurrenceCount: 1,
    },
  };
}

function emailProviderError() {
  return new EmailError({
    name: "validation_error",
    message: `Invalid to: ${MARKERS[0]}@x.example`,
  });
}

function serverErrorEchoingTarget() {
  return new Response(null, { status: 500, statusText: `No such hook ${MARKERS[1]}` });
}

async function webhookSecret() {
  const { env } = await import("~/env.server");
  return encryptSecret(env.ENCRYPTION_KEYRING, "whsec_test");
}

describe("alert delivery logs and spans", () => {
  postgresTest("a failing error group webhook keeps only the host", async ({ prisma }) => {
    const { slug, project, environment } = await seedProject(prisma);
    const channel = await prisma.projectAlertChannel.create({
      data: {
        friendlyId: slug,
        name: "hook",
        type: "WEBHOOK",
        properties: { url: markerUrl(), secret: await webhookSecret() },
        alertTypes: ["ERROR_GROUP"],
        projectId: project.id,
      },
    });
    const { tracer, exporter } = createInMemoryTracing();
    const service = new DeliverErrorGroupAlertService({
      prisma,
      fetchWebhook: async () => serverErrorEchoingTarget(),
    });

    const error = await startSpan(tracer, "job", () =>
      service.call(errorGroupPayload(channel.id, project.id, environment))
    ).catch((e) => e);

    expect(error.message).toBe(`Failed to send error group alert webhook to ${HOST}`);
    expectNoMarkers(sentryForm(error));
    const failureLog = logs.find(
      (log) =>
        (log as { message?: string }).message === "[DeliverErrorGroupAlert] Failed to send webhook"
    );
    expect(failureLog).toHaveProperty("status", 500);
    expect(failureLog).not.toHaveProperty("statusText");
    expectNoMarkers(logs);
    const spans = spansOf(exporter);
    expect(spans[0]?.events.length).toBeGreaterThan(0);
    expectNoMarkers(spans);
  });

  postgresTest("failing legacy webhook deliveries never log the URL", async ({ prisma }) => {
    const { slug, project, environment } = await seedProject(prisma);
    const deployment = await prisma.workerDeployment.create({
      data: {
        contentHash: slug,
        friendlyId: `deployment_${slug}`,
        shortCode: slug,
        version: "20260101.1",
        projectId: project.id,
        environmentId: environment.id,
        status: "DEPLOYED",
      },
    });
    const secret = await webhookSecret();
    const redirectLoop: typeof safeWebhookFetch = async (url) => {
      nextRedirectUrl(url, markerUrl(), 5, 5);
      return new Response(null);
    };
    const serverError: typeof safeWebhookFetch = async () => serverErrorEchoingTarget();
    const cases: {
      name: string;
      properties: Record<string, unknown>;
      type: "TASK_RUN" | "DEPLOYMENT_SUCCESS";
      fetchWebhook?: typeof safeWebhookFetch;
      reason?: string;
    }[] = [
      { name: "invalid properties", properties: { url: markerUrl() }, type: "TASK_RUN" },
      { name: "run missing", properties: { url: markerUrl(), secret }, type: "TASK_RUN" },
      {
        name: "redirect limit",
        properties: { url: markerUrl(), secret },
        type: "DEPLOYMENT_SUCCESS",
        fetchWebhook: redirectLoop,
        reason: "unsafe_url",
      },
      {
        name: "server error",
        properties: { url: markerUrl(), secret },
        type: "DEPLOYMENT_SUCCESS",
        fetchWebhook: serverError,
        reason: "http_500",
      },
    ];
    const { tracer, exporter } = createInMemoryTracing();

    for (const [index, testCase] of cases.entries()) {
      logs = [];
      const channel = await prisma.projectAlertChannel.create({
        data: {
          friendlyId: `${slug}_${index}`,
          name: testCase.name,
          type: "WEBHOOK",
          properties: testCase.properties,
          alertTypes: [testCase.type],
          projectId: project.id,
        },
      });
      const alert = await prisma.projectAlert.create({
        data: {
          friendlyId: `alert_${slug}_${index}`,
          projectId: project.id,
          environmentId: environment.id,
          channelId: channel.id,
          type: testCase.type,
          workerDeploymentId: testCase.type === "DEPLOYMENT_SUCCESS" ? deployment.id : undefined,
        },
      });

      const service = new DeliverAlertService({ prisma, fetchWebhook: testCase.fetchWebhook });
      const error = await startSpan(tracer, "job", () =>
        service.call(alert.id, { isLastAttempt: false })
      ).catch((e) => e);

      if (testCase.reason) {
        const { attributes } = exporter.getFinishedSpans().at(-1)!;
        const failure = {
          alert_failure_reason: attributes.alert_failure_reason,
          alert_channel_type: attributes.alert_channel_type,
          alert_channel_id: attributes.alert_channel_id,
        };
        expect(failure).toEqual({
          alert_failure_reason: testCase.reason,
          alert_channel_type: "WEBHOOK",
          alert_channel_id: channel.id,
        });
        expectNoMarkers(failure);
      }
      expect(logs.length, testCase.name).toBeGreaterThan(0);
      expectNoMarkers(logs);
      if (error) expectNoMarkers(sentryForm(error));
    }
    const spans = spansOf(exporter);
    expect(spans.flatMap((span) => span.events).some((e) => e.name === "exception")).toBe(true);
    expectNoMarkers(spans);
  });
});

// A real Slack client error: the server echoes the request back, or is already closed.
async function slackClientError(server: "echo-500" | "closed") {
  const echo = http.createServer((req, res) => {
    res.statusCode = 500;
    req.pipe(res);
  });
  await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
  const { port } = echo.address() as AddressInfo;
  if (server === "closed") await new Promise((resolve) => echo.close(resolve));
  const client = new WebClient("xoxb-test", {
    slackApiUrl: `http://127.0.0.1:${port}/api/`,
    retryConfig: { retries: 0 },
  });
  try {
    return await client.chat
      .postMessage({
        channel: "C123",
        text: "alert",
        blocks: [{ type: "section", text: { type: "mrkdwn", text: MARKERS.join(" ") } }],
      })
      .catch((e) => e);
  } finally {
    if (server !== "closed") echo.close();
  }
}

describe("provider errors", () => {
  it.each([
    ["request error", () => slackClientError("closed")],
    ["HTTP error", () => slackClientError("echo-500")],
    [
      "unknown error",
      async () =>
        Object.assign(new Error(MARKERS.join(" ")), { code: "slack_other", original: MARKERS }),
    ],
  ])("a Slack %s is re-thrown without request details", async (_, makeError) => {
    const slackError = await makeError();
    expect(JSON.stringify(redact({ error: slackError }))).toContain(MARKERS[1]);

    const error = toSlackSendError(slackError) as Error;

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(SkipRetryError);
    expectNoMarkers(sentryForm(error));
    expect(logs.length).toBeGreaterThan(0);
    expectNoMarkers(logs);
  });

  it("an email provider error is re-thrown without the recipient", () => {
    const error = toAlertEmailError(emailProviderError());

    expect(error.message).toBe("Failed to send alert email");
    expectNoMarkers(sentryForm(error));
  });
});

describe("alert delivery call sites", () => {
  postgresTest(
    "error group Slack and email failures leave call() without provider details",
    async ({ prisma }) => {
      const { slug, organization, project, environment } = await seedProject(prisma);
      const tokenReference = await prisma.secretReference.create({
        data: { key: `slack_${slug}` },
      });
      const integration = await prisma.organizationIntegration.create({
        data: {
          friendlyId: `int_${slug}`,
          service: "SLACK",
          integrationData: {},
          tokenReferenceId: tokenReference.id,
          organizationId: organization.id,
        },
      });
      const requestError = await slackClientError("closed");
      const cases = [
        {
          type: "SLACK" as const,
          properties: { channelId: "C123", channelName: "#alerts", integrationId: integration.id },
          options: { sendSlackMessage: async () => Promise.reject(requestError) },
          message: "Slack request error",
        },
        {
          type: "EMAIL" as const,
          properties: { email: "alerts@x.example" },
          options: { sendEmail: async () => Promise.reject(emailProviderError()) },
          message: "Failed to send alert email",
        },
      ];

      for (const [index, testCase] of cases.entries()) {
        logs = [];
        const channel = await prisma.projectAlertChannel.create({
          data: {
            friendlyId: `${slug}_${index}`,
            name: testCase.type,
            type: testCase.type,
            properties: testCase.properties,
            alertTypes: ["ERROR_GROUP"],
            projectId: project.id,
          },
        });
        const service = new DeliverErrorGroupAlertService({ prisma, ...testCase.options });

        const error = await service
          .call(errorGroupPayload(channel.id, project.id, environment, MARKERS.join(" ")))
          .catch((e) => e);

        expect(error?.message, testCase.type).toBe(testCase.message);
        expectNoMarkers(sentryForm(error));
        expectNoMarkers(logs);
      }
    }
  );

  postgresTest("a legacy email failure leaves call() without the recipient", async ({ prisma }) => {
    const { slug, project, environment } = await seedProject(prisma);
    const deployment = await prisma.workerDeployment.create({
      data: {
        contentHash: slug,
        friendlyId: `deployment_${slug}`,
        shortCode: slug,
        version: "20260101.1",
        projectId: project.id,
        environmentId: environment.id,
        status: "DEPLOYED",
      },
    });
    const channel = await prisma.projectAlertChannel.create({
      data: {
        friendlyId: slug,
        name: "email",
        type: "EMAIL",
        properties: { email: "alerts@x.example" },
        alertTypes: ["DEPLOYMENT_SUCCESS"],
        projectId: project.id,
      },
    });
    const alert = await prisma.projectAlert.create({
      data: {
        friendlyId: `alert_${slug}`,
        projectId: project.id,
        environmentId: environment.id,
        channelId: channel.id,
        type: "DEPLOYMENT_SUCCESS",
        workerDeploymentId: deployment.id,
      },
    });
    const service = new DeliverAlertService({
      prisma,
      sendEmail: async () => Promise.reject(emailProviderError()),
    });

    const error = await service.call(alert.id, { isLastAttempt: false }).catch((e) => e);

    expect(error).toBeInstanceOf(Error);
    expectNoMarkers(sentryForm(error));
    expectNoMarkers(logs);
  });
});

describe("outgoing webhook requests", () => {
  it.each([
    ["HTTP instrumentation on", undefined, true],
    ["HTTP instrumentation off", false, false],
  ])(
    "%s: no client span with the URL, trace headers as before",
    async (_, propagateTrace, sendsTraceparent) => {
      const { exporter, tracer } = createInMemoryTracing();
      const sentHeaders: Record<string, unknown>[] = [];
      const realHttpsRequest = https.request;
      https.request = function (this: unknown, ...args: Parameters<typeof https.request>) {
        const request = realHttpsRequest.apply(this, args);
        sentHeaders.push(request.getHeaders());
        return request;
      } as typeof https.request;
      const instrumentation = new HttpInstrumentation({ enabled: false });
      const modules = { http, https };
      const definitions = instrumentation
        .getModuleDefinitions()
        .filter((definition) => definition.name in modules);
      for (const definition of definitions) {
        definition.patch?.(modules[definition.name as keyof typeof modules]);
      }
      try {
        await new Promise((resolve) => {
          http
            .request("http://192.0.2.1/control/CONTROLPATH", { signal: AbortSignal.abort() })
            .on("error", resolve)
            .end();
        });
        const traceId = await tracer.startActiveSpan("job", async (span) => {
          await safeWebhookFetch(markerUrl(), {
            method: "POST",
            headers: { "x-trigger-signature-hmacsha256": "sig" },
            body: "{}",
            signal: AbortSignal.abort(),
            propagateTrace,
          }).catch(() => {});
          span.end();
          return span.spanContext().traceId;
        });

        expect(sentHeaders).toHaveLength(1);
        expect(sentHeaders[0]).toHaveProperty("x-trigger-signature-hmacsha256", "sig");
        if (sendsTraceparent) {
          expect(String(sentHeaders[0]?.traceparent).split("-")[1]).toBe(traceId);
        } else {
          expect(sentHeaders[0]).not.toHaveProperty("traceparent");
        }
        const spans = JSON.stringify(spansOf(exporter));
        expect(spans).toContain("CONTROLPATH");
        expectNoMarkers(spans);
      } finally {
        for (const definition of definitions) {
          definition.unpatch?.(modules[definition.name as keyof typeof modules]);
        }
        https.request = realHttpsRequest;
      }
    }
  );
});
