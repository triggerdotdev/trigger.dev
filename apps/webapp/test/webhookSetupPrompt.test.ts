import {
  discordVerifierConfig,
  stripeVerifierConfig,
  webhookProviderConfigs,
  webhookSetupPrompts,
} from "@trigger.dev/core/webhooks";
import { describe, expect, it } from "vitest";
import {
  SECRET_CLEAR_APPROVAL,
  SETUP_STEPS_APPROVAL,
  SETUP_STEPS_LEAD_IN,
  setupPromptField,
} from "~/mcp/tools/format/webhooks";
import { renderWebhookSetupPrompt, type WebhookSetupPromptEndpoint } from "~/v3/webhookSetupPrompt";

const context = {
  webhookUrl: "https://hooks.example.test/webhooks/v1/ingest/op_1",
  apiOrigin: "https://api.example.test",
  dashboardUrl: "https://app.example.test/orgs/o/projects/p/env/dev/webhooks/endpoints/wh_1",
  projectRef: "proj_abc",
  environment: "dev",
};

function endpoint(overrides: Partial<WebhookSetupPromptEndpoint> = {}): WebhookSetupPromptEndpoint {
  return {
    friendlyId: "wh_1",
    declaredId: "payments",
    source: "stripe",
    secretProvisioning: "provider",
    hasSigningSecret: false,
    setupPrompt: webhookSetupPrompts.stripe ?? null,
    tenantId: null,
    routingTargets: [
      {
        type: "task",
        id: "orders",
        taskId: "orders",
        filter: "event.type == 'checkout.session.completed'",
      },
      {
        type: "session",
        id: "support:events",
        taskIdentifier: "support",
        keyTemplate: "{body.customer}",
        deliverAs: "action",
      },
    ],
    verifierArtifact: { kind: "preset", preset: "stripe", config: stripeVerifierConfig() },
    ...overrides,
  };
}

describe("renderWebhookSetupPrompt", () => {
  it("gives the URL, each subscriber's filter and the source's own instructions", () => {
    const prompt = renderWebhookSetupPrompt(endpoint(), context);

    expect(prompt).toContain(`Webhook URL: ${context.webhookUrl}`);
    expect(prompt).toContain(
      "- orders (task orders): `event.type == 'checkout.session.completed'`"
    );
    expect(prompt).toContain("- support:events (agent support): every event");
    expect(prompt).toContain("stripe webhook_endpoints create");
    expect(prompt).not.toContain("<untrusted-data");
    expect(prompt).not.toContain(SETUP_STEPS_LEAD_IN);
    expect(prompt).toContain('projectRef "proj_abc", environment "dev", endpointId "wh_1"');
    expect(prompt).toContain("PUT https://api.example.test/api/v1/webhooks/endpoints/wh_1/secret");
    expect(prompt).toContain("Signing secret: not set");
  });

  it("stores a provider-issued secret and generates an integrator-chosen one", () => {
    expect(renderWebhookSetupPrompt(endpoint(), context)).toContain(
      "stripe issues the signing secret when you create the webhook. Store it with `set_webhook_secret`."
    );

    const github = renderWebhookSetupPrompt(
      endpoint({ source: "github", secretProvisioning: "integrator", setupPrompt: null }),
      context
    );
    expect(github).toContain("Generate one with `generate_webhook_secret`");
    expect(github).not.toContain("Store it with `set_webhook_secret`");
    expect(github).toContain("Find where github lets you add a webhook.");
  });

  // Catches: an agent storing a provider-captured token with set_webhook_secret, which drops the
  // capture marker and hides the token the user must paste back into the provider.
  it("lets a capturing source store its own secret instead of asking for set_webhook_secret", () => {
    const notion = endpoint({
      source: "notion",
      setupPrompt: webhookSetupPrompts.notion ?? null,
      verifierArtifact: {
        kind: "config",
        config: webhookProviderConfigs.notion.config(),
        secretCapture: webhookProviderConfigs.notion.secretCapture,
      },
    });

    const before = renderWebhookSetupPrompt(notion, context);
    expect(before).toContain("Don't store a secret.");
    expect(before).not.toContain("Store it with `set_webhook_secret`");

    const after = renderWebhookSetupPrompt({ ...notion, hasSigningSecret: true }, context);
    expect(after).not.toContain("only replace it when");
    // Clearing has to come before registering: the provider sends its token on creation.
    expect(after.indexOf("Clear signing secret")).toBeLessThan(
      after.indexOf("register the webhook URL")
    );
    expect(after).not.toContain(SETUP_STEPS_APPROVAL);
    expect(after).not.toContain(SECRET_CLEAR_APPROVAL);
    const dashboardNoSteps = renderWebhookSetupPrompt(
      { ...notion, hasSigningSecret: true, setupPrompt: null },
      context
    );
    expect(dashboardNoSteps).not.toContain(SECRET_CLEAR_APPROVAL);
    for (const text of [after, dashboardNoSteps]) {
      expect(text).toContain("(not just checking an existing one), first ask the user");
    }

    const render = (setupPrompt: string | null) =>
      renderWebhookSetupPrompt(
        { ...notion, hasSigningSecret: true, setupPrompt },
        context,
        setupPromptField
      );
    const inOrder = (text: string, ...parts: string[]) => {
      const at = parts.map((part) => text.indexOf(part));
      expect(at).not.toContain(-1);
      expect(at).toEqual([...at].sort((a, b) => a - b));
    };

    const saved = render(notion.setupPrompt);
    inOrder(saved, SETUP_STEPS_APPROVAL, "Clear signing secret", "register the webhook URL");
    expect(saved).toContain(SETUP_STEPS_LEAD_IN);
    expect(saved).not.toContain(SECRET_CLEAR_APPROVAL);

    for (const setupPrompt of [null, "  \n "]) {
      const text = render(setupPrompt);
      inOrder(
        text,
        "If you're creating a new",
        SECRET_CLEAR_APPROVAL,
        "Clear signing secret",
        "register the webhook URL"
      );
      expect(text).not.toContain(SETUP_STEPS_APPROVAL);
      expect(text).not.toContain(SETUP_STEPS_LEAD_IN);
    }
    for (const consent of [SETUP_STEPS_APPROVAL, SECRET_CLEAR_APPROVAL, SETUP_STEPS_LEAD_IN]) {
      expect(consent).toMatch(/user/i);
      expect(consent).toMatch(/go-ahead|agree|approv/i);
    }

    const nothingToClear = renderWebhookSetupPrompt(
      { ...notion, setupPrompt: null },
      context,
      setupPromptField
    );
    expect(nothingToClear).not.toContain(SETUP_STEPS_APPROVAL);
    expect(nothingToClear).not.toContain(SECRET_CLEAR_APPROVAL);
    expect(nothingToClear).not.toContain(SETUP_STEPS_LEAD_IN);
  });

  it("asks for the public key on an asymmetric source and warns before replacing a set secret", () => {
    const prompt = renderWebhookSetupPrompt(
      endpoint({
        source: "discord",
        hasSigningSecret: true,
        verifierArtifact: { kind: "preset", preset: "discord", config: discordVerifierConfig() },
      }),
      context
    );

    expect(prompt).toContain("Public key: set");
    expect(prompt).toContain("Copy its public key and store it with `set_webhook_secret`.");
    expect(prompt).toContain("A public key is already set; only replace it when");
    expect(prompt).toContain("pass `previousSecretTtlSeconds`");
  });

  it("stores an asymmetric source's public key before registering the URL", () => {
    const discord = renderWebhookSetupPrompt(
      endpoint({
        source: "discord",
        setupPrompt: webhookSetupPrompts.discord ?? null,
        verifierArtifact: { kind: "preset", preset: "discord", config: discordVerifierConfig() },
      }),
      context
    );
    expect(discord).toMatch(
      /1\. discord signs deliveries with a key pair\..*before registering the URL\./
    );
    expect(discord).toContain("2. Register the webhook URL with discord");

    const stripe = renderWebhookSetupPrompt(endpoint(), context);
    expect(stripe).toContain("1. Register the webhook URL with stripe");
    expect(stripe).toContain("2. stripe issues the signing secret");
  });

  it("asks which events to send when nothing subscribes yet", () => {
    const prompt = renderWebhookSetupPrompt(endpoint({ routingTargets: [] }), context);

    expect(prompt).toContain("Nothing subscribes to this endpoint yet");
  });
});
