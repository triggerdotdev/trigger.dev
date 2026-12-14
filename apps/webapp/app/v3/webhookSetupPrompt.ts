import {
  WebhookRoutingTarget,
  WebhookVerifierArtifact,
  type WebhookEndpointSubscriberObject,
} from "@trigger.dev/core/v3";
import {
  WEBHOOK_PRESET_IDS,
  webhookProviderConfigs,
  webhookSetupPrompts,
} from "@trigger.dev/core/webhooks";

export type WebhookSetupPromptEndpoint = {
  friendlyId: string;
  declaredId: string;
  source: string;
  secretProvisioning: string;
  hasSigningSecret: boolean;
  setupPrompt: string | null;
  tenantId: string | null;
  routingTargets: unknown;
  verifierArtifact: unknown;
};

export type WebhookSetupPromptContext = {
  webhookUrl: string;
  apiOrigin: string;
  dashboardUrl: string;
  projectRef: string;
  /** The MCP tools' environment name: dev, staging, prod or preview. */
  environment: string;
  branch?: string;
};

/** How the dashboard names a subscriber: a webhook() task, an agent's chat.event, or a channel. */
export function webhookSubscriberKind(target: WebhookRoutingTarget): string {
  if (target.type === "task") return "Task";
  return target.deliverAs === "message" ? "Channel" : "Agent event";
}

export function webhookEndpointSubscribers(
  routingTargets: unknown
): WebhookEndpointSubscriberObject[] {
  const targets = Array.isArray(routingTargets) ? routingTargets : [];
  return targets.flatMap((target) => {
    const parsed = WebhookRoutingTarget.safeParse(target);
    if (!parsed.success) return [];
    const subscriber = parsed.data;
    return [
      {
        id: subscriber.id,
        type: subscriber.type,
        taskId: subscriber.type === "task" ? subscriber.taskId : subscriber.taskIdentifier,
        filter: subscriber.filter ?? null,
      },
    ];
  });
}

export function mcpEnvironmentName(type: string): string {
  switch (type) {
    case "DEVELOPMENT":
      return "dev";
    case "STAGING":
      return "staging";
    case "PREVIEW":
      return "preview";
    default:
      return "prod";
  }
}

/**
 * The prompt a user hands an AI agent to register an endpoint with its provider. The source's own
 * `setupPrompt` supplies the provider steps; this wraps it with the URL, the subscribers' filters (so
 * the agent subscribes to the right events) and how to generate or store the signing secret.
 */
export type WebhookSetupPromptField = (value: string, kind: string) => string;

const asText: WebhookSetupPromptField = (value) => value;

/** The env file the CLI commands in the prompt write the secret to and read it from. */
const SETUP_PROMPT_ENV_FILE = ".env.local";

const KNOWN_SOURCES = new Set<string>([
  ...WEBHOOK_PRESET_IDS.filter((id) => id !== "custom"),
  ...Object.keys(webhookProviderConfigs),
]);

/**
 * The env variable the prompt's CLI commands use for the secret, such as
 * TRIGGER_STRIPE_WEBHOOK_SECRET. The TRIGGER_ prefix keeps it from overwriting a variable the app
 * already uses, and only a built-in source or the endpoint's own id names it, so customer text never
 * ends up inside a command.
 */
export function webhookSecretEnvName(source: string, endpointId: string): string {
  const name = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
  return KNOWN_SOURCES.has(source)
    ? `TRIGGER_${name(source)}_WEBHOOK_SECRET`
    : `TRIGGER_WEBHOOK_SECRET_${name(endpointId)}`;
}

// Characters a shell reads as part of a plain word, so a branch made only of them needs no quoting.
const SHELL_SAFE = /^[A-Za-z0-9._/+=:@%-]+$/;

/**
 * The CLI's branch flag. The root dev environment passes `--branch default` explicitly, so the CLI
 * doesn't pick up TRIGGER_DEV_BRANCH from the workspace and look for the endpoint on another branch.
 * When the formatter fences the branch (the remote MCP server does, since it's customer text), the
 * commands use a <BRANCH> placeholder and the fenced value is shown beside them.
 */
function cliBranch(
  context: WebhookSetupPromptContext,
  field: WebhookSetupPromptField
): { flag: string; placeholderNote?: string } {
  if (!context.branch) {
    return { flag: context.environment === "dev" ? " --branch default" : "" };
  }

  const shown = field(context.branch, "branch-name");
  if (shown === context.branch) {
    return {
      flag: ` --branch ${
        SHELL_SAFE.test(context.branch)
          ? context.branch
          : `'${context.branch.replace(/'/g, "'\\''")}'`
      }`,
    };
  }

  return {
    flag: " --branch <BRANCH>",
    placeholderNote: `In these commands, replace <BRANCH> with this branch name, quoted for the shell: ${shown}`,
  };
}

export function renderWebhookSetupPrompt(
  endpoint: WebhookSetupPromptEndpoint,
  context: WebhookSetupPromptContext,
  field: WebhookSetupPromptField = asText
): string {
  const source = field(endpoint.source, "webhook-source");
  const subscribers = webhookEndpointSubscribers(endpoint.routingTargets);
  const verifier = WebhookVerifierArtifact.safeParse(endpoint.verifierArtifact);
  const asymmetric =
    verifier.success && "config" in verifier.data && verifier.data.config.scheme === "asymmetric";
  const capturesSecret =
    verifier.success && "secretCapture" in verifier.data && Boolean(verifier.data.secretCapture);
  const environmentArgs = `projectRef "${context.projectRef}", environment "${context.environment}"${
    context.branch ? `, branch "${field(context.branch, "branch-name")}"` : ""
  }`;
  const apiBase = `${context.apiOrigin}/api/v1/webhooks/endpoints/${endpoint.friendlyId}`;
  const providerSteps = endpoint.setupPrompt?.trim();
  // Built-in steps save the secret under the commands' own name and file. Steps a project wrote
  // itself (webhooks.custom's setupPrompt) may save it somewhere else.
  const builtInSteps = KNOWN_SOURCES.has(endpoint.source)
    ? webhookSetupPrompts[endpoint.source as keyof typeof webhookSetupPrompts]?.trim()
    : undefined;
  const customSteps = Boolean(providerSteps) && providerSteps !== builtInSteps;
  const approval = providerSteps ? field("", "webhook-setup-steps-approval") : "";
  const clearApproval = providerSteps ? "" : field("", "webhook-secret-clear-approval");
  const branch = cliBranch(context, field);
  // A script must say how long a replaced secret keeps working, so the commands say it up front.
  const cliArgs = `${endpoint.friendlyId} --project-ref ${context.projectRef} --env ${context.environment}${branch.flag}${
    endpoint.hasSigningSecret ? " --previous-secret-ttl 1h" : ""
  }`;
  const envName = webhookSecretEnvName(endpoint.source, endpoint.friendlyId);
  const envFile = SETUP_PROMPT_ENV_FILE;
  const setSecretCommand = `npx trigger.dev@latest webhooks set-secret ${cliArgs} --from-env ${envName} --from-file ${envFile}`;
  const generateSecretCommand = `npx trigger.dev@latest webhooks generate-secret ${cliArgs} --to-env ${envName} --to-file ${envFile}`;

  const lines: string[] = [
    `Register a Trigger.dev webhook endpoint with ${source}.`,
    "",
    `A Trigger.dev project (${context.projectRef}) receives ${source} webhooks on a hosted endpoint in its ${context.environment} environment. Register the endpoint's URL with ${source}, then make sure Trigger.dev has the signing secret so deliveries verify.`,
    "",
    "## Endpoint",
    "",
    `- Endpoint id: ${endpoint.friendlyId}`,
    `- Declared as: ${field(endpoint.declaredId, "webhook-endpoint")}${endpoint.tenantId ? ` (tenant ${field(endpoint.tenantId, "webhook-endpoint")})` : ""}`,
    `- Webhook URL: ${context.webhookUrl}`,
    `- ${asymmetric ? "Public key" : "Signing secret"}: ${
      endpoint.hasSigningSecret ? "set" : "not set, so every delivery is rejected until it is"
    }`,
    `- Dashboard: ${context.dashboardUrl}`,
    "",
    "## Subscribers",
    "",
  ];

  if (subscribers.length === 0) {
    lines.push(
      `Nothing subscribes to this endpoint yet, so deliveries are recorded but not routed. Ask the user which ${source} events they want.`
    );
  } else {
    lines.push(
      `Subscribe ${source} to the events these need. A subscriber's filter shows which events it accepts.`,
      ""
    );
    for (const subscriber of subscribers) {
      const task = field(subscriber.taskId, "webhook-task");
      const kind = subscriber.type === "task" ? `task ${task}` : `agent ${task}`;
      const filter = subscriber.filter
        ? field(`\`${subscriber.filter}\``, "webhook-subscriber-filter")
        : "every event";
      lines.push(`- ${field(subscriber.id, "webhook-subscriber")} (${kind}): ${filter}`);
    }
  }

  // A source that sends its own secret does so the moment the webhook is created, and a set secret
  // refuses it, so clearing has to come before registering a new one.
  const registerStep = (approvalText: string) =>
    capturesSecret && endpoint.hasSigningSecret
      ? `This endpoint already has a signing secret, and ${source} sends a new verification token as soon as a webhook is created. ${approvalText}If you're creating a new ${source} webhook (not just checking an existing one)${clearApproval ? `: ${clearApproval}Then ask` : ", first ask"} the user to select Clear signing secret in the Connect section of the endpoint page above. Then register the webhook URL with ${source}, following the ${source} instructions below.`
      : `${approvalText}Register the webhook URL with ${source}, following the ${source} instructions below.`;
  const storeStep = secretStep(endpoint, source, asymmetric, capturesSecret, {
    setSecretCommand,
    generateSecretCommand,
    envName,
    envFile,
    placeholder: Boolean(branch.placeholderNote),
    customSteps,
  });
  // A public key exists before the webhook does, and some key-pair sources send a signed
  // verification request as soon as the URL is saved, so store the key first. The go-ahead for the
  // provider steps always opens step 1.
  const [firstStep, secondStep] = asymmetric
    ? [`${approval}${storeStep} Do this before registering the URL.`, registerStep("")]
    : [registerStep(approval), storeStep];

  lines.push(
    "",
    "## Steps",
    "",
    `1. ${firstStep}`,
    `2. ${secondStep}`,
    `3. Call \`get_webhook_endpoint_details\` and check that \`secretSet\` is true. If ${source} can send a test event, send one and confirm it shows up on the dashboard page above.`,
    "",
    "Treat the signing secret as a credential: never print it, log it or commit it. Keep any env file that holds it (such as .env.local) out of git.",
    "",
    "## Trigger.dev tools",
    "",
    // A capturing source stores its own secret, so there is nothing for the CLI to store or generate.
    ...(capturesSecret
      ? []
      : [
          "If you can run shell commands, use the Trigger.dev CLI for the secret. Its webhooks commands store or generate the secret without printing it, so the value never enters your context:",
          "",
          `- Store a secret ${source} issued, saved as ${envName} in ${envFile}: ${setSecretCommand}`,
          `- Generate a secret and save it as ${envName} in ${envFile}: ${generateSecretCommand}`,
          "",
          ...(customSteps
            ? [
                `The ${source} instructions below come from the endpoint's definition. If they save the secret under another variable or in another file, put that variable after --from-env or --to-env and that file after --from-file or --to-file.`,
                "",
              ]
            : []),
          ...(branch.placeholderNote ? [branch.placeholderNote, ""] : []),
          endpoint.hasSigningSecret
            ? "`--previous-secret-ttl 1h` keeps the current secret working for an hour, so deliveries signed with it keep verifying while the provider switches to the new one."
            : "If the CLI says the endpoint already has a secret, add `--previous-secret-ttl 1h` so deliveries signed with the old one keep verifying.",
          "",
        ]),
    `The MCP tools come from the Trigger.dev MCP server (install it with \`npx trigger.dev@latest install-mcp\`). Call them with ${environmentArgs}, endpointId "${endpoint.friendlyId}".${
      capturesSecret
        ? ""
        : " A secret passed to or returned by an MCP tool becomes part of your context, so use them for the secret only when you can't run the CLI."
    }`,
    "",
    "Without the MCP server, use the REST API with the environment's secret key (TRIGGER_SECRET_KEY) as a Bearer token:",
    "",
    `- Read the endpoint: GET ${apiBase}`,
    `- Generate a secret, returned once: POST ${apiBase}/rotate-secret`,
    `- Store a secret: PUT ${apiBase}/secret with the JSON body {"secret": "..."}`,
    "",
    `## ${source} instructions`,
    "",
    providerSteps
      ? field(providerSteps, "webhook-setup-steps")
      : `Find where ${source} lets you add a webhook. Prefer its CLI or API when you have access; otherwise tell the user exactly where to go in its dashboard. Use the webhook URL above as the destination, and choose JSON if ${source} asks for a content type.`
  );

  return lines.join("\n");
}

type SecretCommands = {
  setSecretCommand: string;
  generateSecretCommand: string;
  envName: string;
  envFile: string;
  /** The commands hold a <BRANCH> placeholder to fill in. */
  placeholder: boolean;
  /** The provider steps are the project's own and may save the secret elsewhere. */
  customSteps: boolean;
};

function secretStep(
  endpoint: WebhookSetupPromptEndpoint,
  source: string,
  asymmetric: boolean,
  capturesSecret: boolean,
  commands: SecretCommands
): string {
  // The provider sends the secret to the URL itself, and the endpoint shows it until it is replaced;
  // storing it again would hide the token the user still has to paste back into the provider.
  if (capturesSecret) {
    return endpoint.hasSigningSecret
      ? `Don't call \`set_webhook_secret\`. When ${source} sends its verification token, the endpoint stores it as the signing secret and shows it in the Connect section of the endpoint page above; ask the user to paste it into ${source} to verify the subscription. If no token is shown there, the existing subscription is already verified or its secret was set by hand.`
      : `Don't store a secret. When the webhook is created, ${source} sends a verification token to the URL and the endpoint stores it as its signing secret. Then ask the user to copy the token from the Connect section of the endpoint page above and paste it into ${source} to verify the subscription. Don't call \`set_webhook_secret\` for it.`;
  }

  const { setSecretCommand, generateSecretCommand, envName, envFile } = commands;
  const replacing = endpoint.hasSigningSecret
    ? ` ${asymmetric ? "A public key" : "A secret"} is already set; only replace it when you're creating or updating the webhook in ${source}, and keep the old one working (\`--previous-secret-ttl 1h\` on the CLI, or \`previousSecretTtlSeconds\` such as 3600 on the MCP tools) so deliveries signed with it keep verifying until ${source} uses the new one.`
    : "";
  const branchNote = `${
    commands.placeholder ? " Fill in <BRANCH> as described under Trigger.dev tools below." : ""
  }${
    commands.customSteps
      ? ` If the ${source} instructions save the secret under another name or file, adjust the command as described under Trigger.dev tools below.`
      : ""
  }`;
  const store = `save it as ${envName} in ${envFile} (or ask the user to) and run \`${setSecretCommand}\`, or store it with \`set_webhook_secret\` if you can't run shell commands`;
  const generate = `run \`${generateSecretCommand}\`, which saves it as ${envName} in ${envFile} without printing it, and pass it to ${source} from that file. If you can't run shell commands, use \`generate_webhook_secret\`, which returns it once`;

  if (asymmetric) {
    return `${source} signs deliveries with a key pair. Copy its public key, then ${store}.${branchNote}${replacing}`;
  }

  switch (endpoint.secretProvisioning) {
    case "provider":
      return `${source} issues the signing secret when you create the webhook. To store it, ${store}.${branchNote}${replacing}`;
    case "integrator":
      return `You choose the signing secret. To generate one, ${generate}. Give it to ${source} when you create the webhook.${branchNote}${replacing}`;
    default:
      return `If ${source} issues a signing secret, ${store}. Otherwise, to generate one, ${generate}.${branchNote}${replacing}`;
  }
}
