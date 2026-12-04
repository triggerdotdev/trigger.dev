import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { WebhookError, webhooks } from "./webhooks.js";

const SECRET = "test-alert-webhook-secret";

function sign(payload: string, secret = SECRET) {
  return createHmac("sha256", secret).update(payload).digest("hex");
}

// Matches the payload the webapp builds in deliverAlertEvent.server.ts (deliverWebhookChannel).
const alertRaisedPayload = {
  id: "alert-event:alev_123:channel:ch_456",
  created: "2026-11-30T12:00:00.000Z",
  webhookVersion: "2026-09-17",
  type: "alert.raised",
  object: {
    alert: { id: "alert_123", name: null, capabilityKey: "limits.api" },
    event: {
      id: "alev_123",
      type: "raised",
      at: "2026-11-30T12:00:00.000Z",
      facts: { component: "limits.api", signal: "approaching", usedPercent: 84 },
    },
    environment: { id: "env_123" },
    organization: { id: "org_123" },
    project: { id: "proj_123" },
  },
};

const deploymentSuccessPayload = {
  id: "wh_deploy_1",
  created: "2026-11-30T12:00:00.000Z",
  webhookVersion: "2025-07-10",
  type: "alert.deployment.success",
  object: {
    deployment: {
      id: "deploy_1",
      status: "DEPLOYED",
      version: "20261130.1",
      shortCode: "abc123",
      deployedAt: "2026-11-30T12:00:00.000Z",
    },
    tasks: [{ id: "hello-world", filePath: "src/trigger/example.ts", triggerSource: "STANDARD" }],
    environment: { id: "env_123", type: "PRODUCTION", slug: "prod" },
    organization: { id: "org_123", slug: "acme", name: "Acme" },
    project: { id: "proj_123", ref: "proj_abc", slug: "hello", name: "Hello" },
  },
};

describe("webhooks.constructEvent", () => {
  it("accepts an alert.raised webhook from a Limits alert", async () => {
    const payload = JSON.stringify(alertRaisedPayload);

    const event = await webhooks.constructEvent({ payload, header: sign(payload) }, SECRET);

    expect(event.type).toBe("alert.raised");
    if (event.type !== "alert.raised") throw new Error("expected alert.raised");

    // Narrowed to the alert.raised shape
    expect(event.object.alert.name).toBeNull();
    expect(event.object.alert.capabilityKey).toBe("limits.api");
    expect(event.object.event.type).toBe("raised");
    expect(event.object.event.at).toBeInstanceOf(Date);
    expect(event.object.event.at.toISOString()).toBe("2026-11-30T12:00:00.000Z");
    expect(event.object.event.facts).toEqual(alertRaisedPayload.object.event.facts);
    expect(event.object.event.summary).toBeUndefined();
    expect(event.object.project.id).toBe("proj_123");
    expect(event.created).toBeInstanceOf(Date);
  });

  it("accepts an alert.raised webhook passed as a Request, with a name and summary", async () => {
    const payload = JSON.stringify({
      ...alertRaisedPayload,
      object: {
        ...alertRaisedPayload.object,
        alert: { id: "alert_456", name: "Slow queue", capabilityKey: "custom.query" },
        event: { ...alertRaisedPayload.object.event, summary: "p95 duration is 12.4s" },
      },
    });

    const request = new Request("https://example.com/webhooks/alerts", {
      method: "POST",
      headers: { "x-trigger-signature-hmacsha256": sign(payload) },
      body: payload,
    });

    const event = await webhooks.constructEvent(request, SECRET);

    if (event.type !== "alert.raised") throw new Error("expected alert.raised");
    expect(event.object.alert.name).toBe("Slow queue");
    expect(event.object.event.summary).toBe("p95 duration is 12.4s");
  });

  it("still parses existing alert webhook types", async () => {
    const payload = JSON.stringify(deploymentSuccessPayload);

    const event = await webhooks.constructEvent({ payload, header: sign(payload) }, SECRET);

    if (event.type !== "alert.deployment.success") {
      throw new Error("expected alert.deployment.success");
    }
    expect(event.object.deployment.deployedAt).toBeInstanceOf(Date);
    expect(event.object.tasks[0]?.id).toBe("hello-world");
  });

  it("still rejects a bad signature and an unknown type", async () => {
    const payload = JSON.stringify(alertRaisedPayload);
    await expect(
      webhooks.constructEvent({ payload, header: sign(payload, "wrong-secret") }, SECRET)
    ).rejects.toThrow("Invalid signature");

    const unknown = JSON.stringify({ ...alertRaisedPayload, type: "alert.unknown" });
    await expect(
      webhooks.constructEvent({ payload: unknown, header: sign(unknown) }, SECRET)
    ).rejects.toBeInstanceOf(WebhookError);
  });
});
