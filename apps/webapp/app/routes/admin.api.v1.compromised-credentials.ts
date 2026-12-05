import type { ActionFunctionArgs } from "@remix-run/server-runtime";
import { json } from "@remix-run/server-runtime";
import { z } from "zod";
import { prisma } from "~/db.server";
import {
  respondToCompromisedApiKey,
  respondToCompromisedOrganizationAccessToken,
  respondToCompromisedPersonalAccessToken,
  respondToCompromisedRootApiKey,
  type CompromisedCredentialResult,
} from "~/models/compromisedApiKey.server";
import { withAdminApi } from "~/services/adminApi.server";
import { requireBillingServiceRequest } from "~/services/billingServiceAuth.server";

const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

// Every kind names the leaked token's SHA-256, so a caller has to have seen the token: an id alone
// can't contain a credential.
const RequestBodySchema = z.discriminatedUnion("kind", [
  // An environment's root key, current or still in its rotation grace period, identified by its
  // SHA-256 so a key rotated since the report isn't touched.
  z.object({
    kind: z.literal("rootApiKey"),
    environmentId: z.string(),
    apiKeySha256: Sha256Hex,
  }),
  z.object({
    kind: z.literal("apiKey"),
    apiKeyId: z.string(),
    tokenSha256: Sha256Hex,
  }),
  z.object({
    kind: z.literal("personalAccessToken"),
    personalAccessTokenId: z.string(),
    tokenSha256: Sha256Hex,
  }),
  z.object({
    kind: z.literal("organizationAccessToken"),
    organizationAccessTokenId: z.string(),
    tokenSha256: Sha256Hex,
  }),
]);

type RequestBody = z.infer<typeof RequestBodySchema>;

/** True when the id and the token's hash name the same credential, revoked or not. */
async function idMatchesToken(body: Exclude<RequestBody, { kind: "rootApiKey" }>) {
  switch (body.kind) {
    case "apiKey":
      return !!(await prisma.apiKey.findFirst({
        where: { id: body.apiKeyId, keyHash: body.tokenSha256 },
        select: { id: true },
      }));
    case "personalAccessToken":
      return !!(await prisma.personalAccessToken.findFirst({
        where: { id: body.personalAccessTokenId, hashedToken: body.tokenSha256 },
        select: { id: true },
      }));
    case "organizationAccessToken":
      return !!(await prisma.organizationAccessToken.findFirst({
        where: { id: body.organizationAccessTokenId, hashedToken: body.tokenSha256 },
        select: { id: true },
      }));
  }
}

/**
 * Responds to a credential that is known to be compromised: production and staging keys are
 * quarantined and every other key is revoked. Personal and organization access tokens are always
 * revoked.
 */
async function handleAction({ request }: ActionFunctionArgs) {
  await requireBillingServiceRequest(request);

  if (request.method.toUpperCase() !== "POST") {
    return json({ error: "Method Not Allowed" }, { status: 405 });
  }

  const parsed = RequestBodySchema.safeParse(await request.json());
  if (!parsed.success) {
    return json({ error: "Invalid request body", issues: parsed.error.issues }, { status: 400 });
  }

  const body = parsed.data;
  if (body.kind !== "rootApiKey" && !(await idMatchesToken(body))) {
    return json({ error: "Credential not found" }, { status: 404 });
  }

  let result: CompromisedCredentialResult;

  switch (body.kind) {
    case "rootApiKey":
      result = await respondToCompromisedRootApiKey(body);
      break;
    case "apiKey":
      result = await respondToCompromisedApiKey(body);
      break;
    case "personalAccessToken":
      result = await respondToCompromisedPersonalAccessToken(body.personalAccessTokenId);
      break;
    case "organizationAccessToken":
      result = await respondToCompromisedOrganizationAccessToken(body.organizationAccessTokenId);
      break;
  }

  return json(result);
}

export const action = withAdminApi(handleAction);
