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
import {
  renderWebhookSetupPrompt,
  webhookSecretEnvName,
  type WebhookSetupPromptEndpoint,
} from "~/v3/webhookSetupPrompt";
import { currentWebhookSetupPrompt } from "~/v3/webhookSetupPromptLegacy.server";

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
    const stripe = renderWebhookSetupPrompt(endpoint(), context);
    expect(stripe).toContain(
      "stripe issues the signing secret when you create the webhook. To store it,"
    );
    expect(stripe).toContain(
      "npx trigger.dev@latest webhooks set-secret wh_1 --project-ref proj_abc --env dev --branch default --from-env TRIGGER_STRIPE_WEBHOOK_SECRET --from-file .env.local"
    );
    expect(stripe).toContain("store it with `set_webhook_secret` if you can't run shell commands");

    const github = renderWebhookSetupPrompt(
      endpoint({ source: "github", secretProvisioning: "integrator", setupPrompt: null }),
      context
    );
    expect(github).toContain(
      "npx trigger.dev@latest webhooks generate-secret wh_1 --project-ref proj_abc --env dev --branch default --to-env TRIGGER_GITHUB_WEBHOOK_SECRET --to-file .env.local`, which saves it as TRIGGER_GITHUB_WEBHOOK_SECRET in .env.local without printing it"
    );
    expect(github).toContain("use `generate_webhook_secret`, which returns it once");
    expect(github).not.toContain("To store it,");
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
    expect(before).not.toContain("To store it,");
    expect(before).not.toContain("webhooks set-secret");
    expect(before).not.toContain("webhooks generate-secret");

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
    expect(prompt).toContain(
      "Copy its public key, then save it as TRIGGER_DISCORD_WEBHOOK_SECRET in .env.local"
    );
    // A script must say how long the old secret keeps working, so the commands already do.
    expect(prompt).toContain(
      "set-secret wh_1 --project-ref proj_abc --env dev --branch default --previous-secret-ttl 1h --from-env TRIGGER_DISCORD_WEBHOOK_SECRET --from-file .env.local"
    );
    expect(prompt).toContain("A public key is already set; only replace it when");
    expect(prompt).toContain(
      "`--previous-secret-ttl 1h` on the CLI, or `previousSecretTtlSeconds` such as 3600 on the MCP tools"
    );
  });

  it("passes the branch to the CLI commands", () => {
    const prompt = renderWebhookSetupPrompt(endpoint(), {
      ...context,
      environment: "preview",
      branch: "feat-x",
    });

    expect(prompt).toContain(
      "set-secret wh_1 --project-ref proj_abc --env preview --branch feat-x --from-env"
    );
    expect(prompt).not.toContain("<BRANCH>");

    // A branch the shell would split or expand is quoted.
    const odd = renderWebhookSetupPrompt(endpoint(), {
      ...context,
      environment: "preview",
      branch: "it's;$(x)",
    });
    expect(odd).toContain(`--branch 'it'\\''s;$(x)' --from-env`);
  });

  // Catches: the root dev environment's commands following TRIGGER_DEV_BRANCH to another branch.
  it("names the root dev branch explicitly and leaves other environments without a branch", () => {
    expect(renderWebhookSetupPrompt(endpoint(), context)).toContain("--env dev --branch default ");
    for (const environment of ["staging", "prod"]) {
      const prompt = renderWebhookSetupPrompt(endpoint(), { ...context, environment });
      expect(prompt).toContain(`--env ${environment} --from-env TRIGGER_STRIPE_WEBHOOK_SECRET`);
      expect(prompt).not.toContain("--branch");
    }
  });

  // Catches: the remote MCP server's <untrusted-data> fence landing inside a shell command.
  it("keeps fenced branch names out of the commands in the MCP prompt", () => {
    const prompt = renderWebhookSetupPrompt(
      endpoint(),
      { ...context, environment: "preview", branch: "feat-x" },
      setupPromptField
    );

    const commands = prompt.match(/npx trigger\.dev@latest webhooks [^`\n]*/g) ?? [];
    // The store step plus the set-secret and generate-secret commands under Trigger.dev tools.
    expect(commands.length).toBe(3);
    for (const command of commands) {
      expect(command).not.toContain("untrusted-data");
      expect(command).toContain("--env preview --branch <BRANCH> --");
    }
    expect(prompt).toMatch(
      /replace <BRANCH> with this branch name, quoted for the shell: <untrusted-data source="branch-name" boundary="[0-9a-f]+">feat-x<\/untrusted-data/
    );
    expect(prompt).toContain("Fill in <BRANCH> as described under Trigger.dev tools below.");
    // The MCP tool arguments keep the fenced value, as before.
    expect(prompt).toMatch(/branch "<untrusted-data source="branch-name"/);

    const root = renderWebhookSetupPrompt(endpoint(), context, setupPromptField);
    expect(root).toContain("--env dev --branch default ");
    expect(root).not.toContain("<BRANCH>");
  });

  // Catches: the provider steps and the CLI commands naming different variables or files.
  it("uses the same env variable and file as the provider steps", () => {
    const stripe = renderWebhookSetupPrompt(endpoint(), context);
    expect(webhookSetupPrompts.stripe).toContain("TRIGGER_STRIPE_WEBHOOK_SECRET");
    expect(webhookSetupPrompts.stripe).toContain(">> .env.local");
    expect(stripe).toContain("--from-env TRIGGER_STRIPE_WEBHOOK_SECRET --from-file .env.local");

    const github = renderWebhookSetupPrompt(
      endpoint({
        source: "github",
        secretProvisioning: "integrator",
        setupPrompt: webhookSetupPrompts.github ?? null,
      }),
      context
    );
    expect(webhookSetupPrompts.github).toContain(
      "grep '^TRIGGER_GITHUB_WEBHOOK_SECRET=' .env.local"
    );
    expect(github).toContain("--to-env TRIGGER_GITHUB_WEBHOOK_SECRET --to-file .env.local");

    expect(webhookSecretEnvName("cal-com", "wh_1")).toBe("TRIGGER_CAL_COM_WEBHOOK_SECRET");
    // Customer-chosen source names never reach a command.
    expect(webhookSecretEnvName("custom", "wh_1")).toBe("TRIGGER_WEBHOOK_SECRET_WH_1");
    expect(webhookSecretEnvName("acme; rm -rf /", "wh_abc")).toBe("TRIGGER_WEBHOOK_SECRET_WH_ABC");
  });

  // Catches: a provider example that prints the secret or puts it in a process's arguments.
  it("keeps the secret out of output and command lines in the Stripe and GitHub examples", () => {
    expect(webhookSetupPrompts.stripe).toMatch(
      /stripe webhook_endpoints create .*\| jq -er .*>> \.env\.local/
    );
    expect(webhookSetupPrompts.github).toContain('-F "config[secret]=@-"');
    expect(webhookSetupPrompts.github).not.toMatch(/config\[secret\]=\$/);
    // A new .env.local is created readable only by its owner.
    expect(webhookSetupPrompts.stripe).toMatch(
      /\(umask 077; stripe webhook_endpoints create .*>> \.env\.local\)/
    );
    // Without a shell, the fallback covers organization webhooks and GitHub Apps too.
    expect(webhookSetupPrompts.github).toContain("for a repository or organization");
    expect(webhookSetupPrompts.github).toContain("GitHub App's settings");
  });

  // Catches: an endpoint deployed with an older SDK keeping provider steps that print the secret.
  it("swaps old built-in Stripe and GitHub steps for the current ones", () => {
    const oldStripe = [
      "Stripe issues a signing secret (it starts with whsec_) for each webhook endpoint.",
      "Create the endpoint with the Stripe CLI or API to read the secret from the response:",
      '  stripe webhook_endpoints create -d url="<webhook URL>" -d "enabled_events[]=<event type>"',
      "or POST https://api.stripe.com/v1/webhook_endpoints with `url` and `enabled_events[]`. The response's `secret` field is the signing secret.",
      "In the Stripe Dashboard, the user can instead open the Webhooks tab in Workbench, choose Create an event destination with the Snapshot payload format and the webhook URL, then choose Reveal secret on the destination's settings page.",
      "Choose enabled_events from the subscribers' filters, which compare `event.type`. Use `*` only when a subscriber has no filter.",
      "Use a test mode key for dev and staging environments and a live mode key for production.",
    ].join("\n");
    expect(currentWebhookSetupPrompt("stripe", oldStripe)).toBe(webhookSetupPrompts.stripe);

    const rendered = renderWebhookSetupPrompt(
      endpoint({ setupPrompt: currentWebhookSetupPrompt("stripe", oldStripe) }),
      context
    );
    expect(rendered).toContain("| jq -er");
    expect(rendered).not.toContain("adjust the command");

    // The current steps, a project's own steps and other sources are left alone.
    expect(currentWebhookSetupPrompt("stripe", webhookSetupPrompts.stripe!)).toBe(
      webhookSetupPrompts.stripe
    );
    expect(currentWebhookSetupPrompt("stripe", "Our own Stripe steps")).toBe(
      "Our own Stripe steps"
    );
    expect(currentWebhookSetupPrompt("custom", oldStripe)).toBe(oldStripe);
    expect(currentWebhookSetupPrompt("github", null)).toBeNull();
  });

  // Catches: the commands reading a variable and file the project's own steps never wrote.
  it("tells the agent to follow a custom recipe's variable and file", () => {
    const custom = renderWebhookSetupPrompt(
      endpoint({
        source: "custom",
        secretProvisioning: "either",
        setupPrompt: "Save the issued secret as ACME_SECRET in .env.",
        verifierArtifact: null,
      }),
      context
    );
    expect(custom).toContain("--from-env TRIGGER_WEBHOOK_SECRET_WH_1 --from-file .env.local");
    expect(custom).toContain(
      "If they save the secret under another variable or in another file, put that variable after --from-env or --to-env and that file after --from-file or --to-file."
    );
    expect(custom).toContain("adjust the command as described under Trigger.dev tools below.");

    // Built-in steps already use the commands' name and file.
    const stripe = renderWebhookSetupPrompt(endpoint(), context);
    expect(stripe).not.toContain("adjust the command");
    expect(stripe).not.toContain("put that variable after --from-env");
    // No provider steps at all: nothing to adapt to.
    expect(renderWebhookSetupPrompt(endpoint({ setupPrompt: null }), context)).not.toContain(
      "adjust the command"
    );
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
