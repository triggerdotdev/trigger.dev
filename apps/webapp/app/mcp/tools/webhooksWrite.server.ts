import { importPublicKey } from "@internal/webhook-engine";
import { WebhookPreviousSecretTtlSeconds, WebhookVerifierArtifact } from "@trigger.dev/core/v3";
import { z } from "zod";
import { webhookPrisma, webhookReplica } from "~/db.server";
import { env as serverEnv } from "~/env.server";
import { clickhouseFactory } from "~/services/clickhouse/clickhouseFactoryInstance.server";
import { webhookDeliveriesRepository } from "~/services/webhookDeliveriesRepository/webhookDeliveriesRepository.server";
import { webhookEndpointLookup } from "~/v3/webhookEndpointLookup";
import { webhookEngine } from "~/v3/webhookEngine.server";
import {
  ASYMMETRIC_GENERATE_REFUSAL,
  generateWebhookSigningSecret,
  isAsymmetricWebhookEndpoint,
  storeWebhookSigningSecret,
} from "~/v3/webhookSigningSecret.server";
import type { McpPreviewRefusal, McpSubject } from "../gate/types";
import type { McpToolDefinition } from "../registry.server";
import { defineReadTool, errorResult, resolveToolEnvironment, textResult } from "./define.server";
import { defineWriteTool, writeAnnotations } from "./defineWrite.server";
import { maskSecretForPreview, quoteForPreview } from "./format/webhooks";
import { DeliveryInput, EndpointInput } from "./schemas/webhooks";
import { WEBHOOKS_NOT_ENABLED } from "./webhooksRead.server";
import {
  ENVIRONMENT_NOT_FOUND,
  echo,
  fence,
  webhookDeliveryNotFound,
  webhookEndpointNotFound,
} from "./format/toolErrors";

const auth = { action: "write", subject: "webhooks" } as const;

const ReplayInput = DeliveryInput.extend({
  targetId: z
    .string()
    .describe(
      "Replay to only this subscriber (its id on the endpoint, from the delivery's targets), even if its filter skipped the event. Omit to replay to every subscriber, re-checking their filters."
    )
    .optional(),
});

const PreviousSecretTtlInput = WebhookPreviousSecretTtlSeconds.optional().describe(
  "Keep accepting the replaced secret for this many seconds (at most 604800, 7 days) so deliveries the provider still signs with it keep verifying. Omit or pass 0 to replace it immediately, for example when it leaked."
);

const GenerateSecretInput = EndpointInput.extend({
  previousSecretTtlSeconds: PreviousSecretTtlInput,
});

const SetSecretInput = EndpointInput.extend({
  secret: z.string().min(1).describe("The signing secret or public key the provider issued"),
  previousSecretTtlSeconds: PreviousSecretTtlInput,
});

function previousSecretNote(expiresAt: string | undefined): string {
  return expiresAt ? ` The previous secret keeps verifying deliveries until ${expiresAt}.` : "";
}

const IMMEDIATE_REPLACEMENT = "Any other secret stops verifying deliveries immediately.";

const ENDPOINT_NOT_FOUND = "Webhook endpoint not found";

const findPreviewEndpoint = async (subject: McpSubject | null, endpointId: string) =>
  subject?.environmentId
    ? webhookPrisma.webhookEndpoint.findFirst({
        where: webhookEndpointLookup(subject.environmentId, endpointId),
        select: { id: true, verifierArtifact: true },
      })
    : null;

async function generateSecretPreview(
  args: z.infer<typeof GenerateSecretInput>,
  subject: McpSubject | null
): Promise<string | McpPreviewRefusal> {
  const endpoint = await findPreviewEndpoint(subject, args.endpointId);
  if (!endpoint) return { refuse: ENDPOINT_NOT_FOUND };
  if (isAsymmetricWebhookEndpoint(endpoint)) return { refuse: ASYMMETRIC_GENERATE_REFUSAL };
  const ttl = args.previousSecretTtlSeconds;
  return [
    `Generate a new random signing secret on the server for webhook endpoint ${quoteForPreview(args.endpointId)} and show it once in the result.`,
    "Nothing in the request chooses the secret.",
    ttl
      ? `The current secret, if any, keeps verifying deliveries for ${ttl} seconds and any older one stops now.`
      : IMMEDIATE_REPLACEMENT,
  ].join(" ");
}

const PUBLIC_KEY_PEM =
  /^\s*-----BEGIN PUBLIC KEY-----([A-Za-z0-9+/=\s]+)-----END PUBLIC KEY-----\s*$/;

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

function spkiBase64(secret: string, encoding: string): string | undefined {
  const body =
    encoding === "spki-der-base64"
      ? secret
      : encoding === "pem"
        ? PUBLIC_KEY_PEM.exec(secret)?.[1]?.replace(/\s/g, "")
        : undefined;
  return body && BASE64.test(body) ? body.replace(/=+$/, "") : undefined;
}

// Shown whole only when the engine imports it as a public key and nothing else is in it.
// Raw bytes stay masked: they could be a private seed.
function isPublicKeyFor(secret: string, verifierArtifact: unknown): boolean {
  const artifact = WebhookVerifierArtifact.safeParse(verifierArtifact);
  if (!artifact.success || !("config" in artifact.data)) return false;
  const config = artifact.data.config;
  if (config.scheme !== "asymmetric") return false;
  const body = spkiBase64(secret, config.publicKeyEncoding ?? "pem");
  if (!body) return false;
  try {
    const key = importPublicKey(secret, config.publicKeyEncoding, config.algorithm);
    const canonical = key.export({ type: "spki", format: "der" }).toString("base64");
    return key.type === "public" && canonical.replace(/=+$/, "") === body;
  } catch {
    return false;
  }
}

async function setSecretPreview(
  args: z.infer<typeof SetSecretInput>,
  subject: McpSubject | null
): Promise<string | McpPreviewRefusal> {
  const endpoint = await findPreviewEndpoint(subject, args.endpointId);
  if (!endpoint) return { refuse: ENDPOINT_NOT_FOUND };
  const name = quoteForPreview(args.endpointId);
  const ttl = args.previousSecretTtlSeconds;
  const change = isPublicKeyFor(args.secret, endpoint.verifierArtifact)
    ? `Set the public key of webhook endpoint ${name} to ${quoteForPreview(args.secret)}. Check it matches the public key your provider shows.`
    : `Set the signing secret of webhook endpoint ${name} to ${maskSecretForPreview(args.secret)} Check it matches the secret your provider shows for this endpoint.`;
  const replacement = ttl
    ? `If this differs from the current secret, the current one keeps verifying deliveries for ${ttl} seconds and any older one stops now.`
    : IMMEDIATE_REPLACEMENT;
  return `${change} ${replacement}`;
}

const findEndpoint = (environmentId: string, endpointId: string) =>
  webhookPrisma.webhookEndpoint.findFirst({
    where: webhookEndpointLookup(environmentId, endpointId),
    select: { id: true, friendlyId: true, verifierArtifact: true },
  });

export const webhooksWriteTools: McpToolDefinition[] = [
  defineWriteTool({
    name: "replay_webhook_delivery",
    title: "Replay Webhook Delivery",
    description:
      "Replay a webhook delivery from its stored event as a new delivery. With no targetId it goes to every subscriber again, re-checking their filters; with targetId it goes to that one subscriber even if its filter skipped the event. Replays trigger real runs, so confirm with the user first.",
    shape: ReplayInput.shape,
    approval: "required",
    destructive: true,
    openWorld: true,
    auth,
    run: async (input, ctx) => {
      if (serverEnv.WEBHOOK_ENABLED !== "1") return errorResult(WEBHOOKS_NOT_ENABLED);
      const environment = await resolveToolEnvironment(ctx);
      if (!environment) return errorResult(ENVIRONMENT_NOT_FOUND);
      const { ability } = ctx;
      if (!ability) {
        return errorResult("This connection is not allowed to replay webhook deliveries.");
      }
      const envType = environment.type;

      const clickhouse = await clickhouseFactory.getClickhouseForOrganization(
        environment.organizationId,
        "standard"
      );
      const original = await webhookDeliveriesRepository({
        clickhouse,
        prisma: webhookReplica,
      }).getDelivery({
        organizationId: environment.organizationId,
        projectId: environment.project.id,
        environmentId: environment.id,
        friendlyId: input.deliveryId,
      });
      if (!original) return errorResult(webhookDeliveryNotFound(input.deliveryId));

      const result = await webhookEngine.replayDelivery({
        id: original.id,
        createdAt: original.createdAt,
        targetId: input.targetId || undefined,
        authorize: (subscribers) =>
          subscribers.flatMap((subscriber) => {
            if (!ability.can("trigger", { type: "tasks", id: subscriber.taskId, envType })) {
              return [subscriber.taskId];
            }
            if (
              subscriber.type === "session" &&
              !ability.can("write", { type: "sessions", envType })
            ) {
              return [`sessions (for ${subscriber.id})`];
            }
            return [];
          }),
      });

      switch (result.outcome) {
        case "forbidden":
          return errorResult(
            `Replaying this delivery needs permissions this connection does not have: ${fence([...new Set(result.denied)].join(", "), "denied-permissions")}. Nothing was replayed.`
          );
        case "replayed":
          return textResult(
            `Replayed ${input.deliveryId}${input.targetId ? ` to ${input.targetId}` : ""} as ${result.deliveryFriendlyId}. Call get_webhook_delivery with ${result.deliveryFriendlyId} once it has processed to see where it went.`
          );
        case "target_not_found":
          return errorResult(
            `The endpoint has no subscriber ${echo(input.targetId ?? "", "webhook-target-id")}. Use get_webhook_endpoint_details to list the subscribers the endpoint has now. Nothing was replayed.`
          );
        case "queue_full":
          return errorResult(
            "This environment has too many webhook deliveries waiting. Nothing was replayed; call replay_webhook_delivery again later."
          );
        default:
          return errorResult(webhookDeliveryNotFound(input.deliveryId));
      }
    },
  }),
  defineWriteTool({
    name: "generate_webhook_secret",
    title: "Generate Webhook Secret",
    description:
      "Generate a new signing secret for a hosted webhook endpoint and return it once, for providers where you choose the secret (for example GitHub). It replaces the existing secret; pass previousSecretTtlSeconds to keep accepting the old one while you update the provider, otherwise deliveries signed with it fail. Never print, log or commit the returned secret. The returned secret enters your context. To keep it out, run the CLI instead: `npx trigger.dev@latest webhooks generate-secret <endpoint> --env <env> --to-env <NAME>` saves it to .env.local without printing it, so you can pass it to the provider by variable name, or `--print` pipes it straight into the provider's CLI. When the endpoint already has a secret, add `--previous-secret-ttl` (for example 24h, or 0 if the old secret leaked). Prefer the CLI whenever you can run shell commands.",
    shape: GenerateSecretInput.shape,
    approval: "required",
    destructive: true,
    openWorld: false,
    auth,
    confirm: { preview: generateSecretPreview },
    run: async (input, ctx) => {
      const environment = await resolveToolEnvironment(ctx);
      if (!environment) return errorResult(ENVIRONMENT_NOT_FOUND);

      const endpoint = await findEndpoint(environment.id, input.endpointId);
      if (!endpoint) return errorResult(webhookEndpointNotFound(input.endpointId));

      const result = await generateWebhookSigningSecret(endpoint, {
        previousSecretTtlSeconds: input.previousSecretTtlSeconds,
      });
      if (!result.ok) return errorResult(`${result.error} Nothing was changed.`);

      return textResult(
        `Generated a new signing secret for ${endpoint.friendlyId}. It is shown once; give it to the provider and don't print, log or commit it.${previousSecretNote(result.previousSecretExpiresAt)}\n\n${result.secret}`
      );
    },
  }),
  {
    ...defineReadTool({
      name: "set_webhook_secret",
      title: "Set Webhook Secret",
      description:
        "Store the signing secret (or public key) a provider issued for a hosted webhook endpoint, for example the whsec_ secret Stripe returns when a webhook endpoint is created. It replaces the existing secret; pass previousSecretTtlSeconds to keep accepting the old one for a while. The secret you pass here enters your context. To keep it out, run the CLI instead, which never prints it: pipe it from the provider's CLI (`<provider command> | npx trigger.dev@latest webhooks set-secret <endpoint> --env <env>`), or read it from an environment variable or the project's .env files (`webhooks set-secret <endpoint> --env <env> --from-env STRIPE_WEBHOOK_SECRET`). When the endpoint already has a secret, add `--previous-secret-ttl` (for example 24h, or 0 if the old secret leaked). Prefer the CLI whenever you can run shell commands.",
      shape: SetSecretInput.shape,
      auth: {
        ...auth,
        confirm: {
          preview: (args, subject) =>
            setSecretPreview(args as z.infer<typeof SetSecretInput>, subject),
        },
      },
      run: async (input, ctx) => {
        const environment = await resolveToolEnvironment(ctx);
        if (!environment) return errorResult(ENVIRONMENT_NOT_FOUND);

        const endpoint = await findEndpoint(environment.id, input.endpointId);
        if (!endpoint) return errorResult(webhookEndpointNotFound(input.endpointId));

        const { previousSecretExpiresAt } = await storeWebhookSigningSecret(
          endpoint,
          input.secret,
          {
            previousSecretTtlSeconds: input.previousSecretTtlSeconds,
          }
        );

        return textResult(
          `Stored the signing secret for ${endpoint.friendlyId}.${previousSecretNote(previousSecretExpiresAt)}`
        );
      },
    }),
    annotations: writeAnnotations("Set Webhook Secret", { destructive: true, openWorld: false }),
    approval: "required",
  },
];
