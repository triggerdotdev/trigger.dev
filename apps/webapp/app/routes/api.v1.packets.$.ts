import { json, type LoaderFunctionArgs } from "@remix-run/server-runtime";
import { isPublicJWT } from "@trigger.dev/core/v3/jwt";
import type { ApiAuthenticationResultSuccess } from "~/services/apiAuth.server";
import { authenticateBearerWithTelemetry } from "~/services/authTelemetry.server";
import { logger } from "~/services/logger.server";
import { apiCors } from "~/utils/apiCors";
import {
  assertPacketNamespaceAccess,
  createPacketUploadRoute,
  PacketParamsSchema,
} from "~/services/packetApi.server";
import { createLoaderApiRoute } from "~/services/routeBuilders/apiBuilder.server";
import { FEATURE_FLAG, isPlainFlagObject } from "~/v3/featureFlags";
import { cachedFlag, orgFlags } from "~/v3/featureFlags.server";
import { generatePresignedUrl, jsonPacketPresignFailure } from "~/v3/objectStore.server";

const { action } = createPacketUploadRoute({ forceNoPrefix: true });
export { action };

const packets = { type: "packets" };
const scopedLoader = createLoaderApiRoute(
  {
    params: PacketParamsSchema,
    allowJWT: true,
    corsStrategy: "all",
    findResource: async () => packets,
    authorization: {
      action: "read",
      resource: (resource) => resource,
    },
  },
  async ({ params, authentication }) => {
    assertPacketNamespaceAccess(authentication, params["*"]);
    return downloadPacket(authentication, params["*"]);
  }
);

async function downloadPacket(authentication: ApiAuthenticationResultSuccess, filename: string) {
  const signed = await generatePresignedUrl(
    authentication.environment.project.externalRef,
    authentication.environment.slug,
    filename,
    "GET"
  );
  return signed.success ? json({ presignedUrl: signed.url }) : jsonPacketPresignFailure(signed);
}

export async function loader(args: LoaderFunctionArgs) {
  const { request, params } = args;
  const bearer = request.headers
    .get("Authorization")
    ?.replace(/^Bearer /, "")
    .trim();
  if (request.method === "OPTIONS" || !bearer || !isPublicJWT(bearer)) {
    return scopedLoader(args);
  }

  try {
    const result = await authenticateBearerWithTelemetry(request, { allowJWT: true });
    if (!result.ok) {
      return apiCors(request, json({ error: result.error }, { status: result.status }));
    }
    if (result.subject.type !== "publicJWT") {
      return apiCors(request, json({ error: "Invalid Public Access Token" }, { status: 401 }));
    }
    if (!result.jwt?.scopes?.length) {
      return apiCors(request, json({ error: "Unauthorized" }, { status: 403 }));
    }
    const key = FEATURE_FLAG.legacyPublicJwtPacketAccess;
    const flags = orgFlags(result.environment.organization);
    const override = isPlainFlagObject(flags) ? flags[key] : undefined;
    const legacy =
      typeof override === "boolean" ? override : await cachedFlag({ key, defaultValue: true });
    if (!legacy && !result.ability.can("read", packets)) {
      return apiCors(request, json({ error: "Unauthorized" }, { status: 403 }));
    }
    const authentication: ApiAuthenticationResultSuccess = {
      ok: true,
      apiKey: bearer,
      type: "PUBLIC_JWT",
      environmentScoped: true,
      credentialKind: result.resolution.credentialKind,
      environment: result.environment,
    };
    const parsed = PacketParamsSchema.safeParse(params);
    if (!parsed.success) {
      return apiCors(request, json({ error: "Params Error" }, { status: 400 }));
    }
    assertPacketNamespaceAccess(authentication, parsed.data["*"], { allowShared: legacy });
    if (legacy) {
      logger.info("Legacy packet download with public token", {
        environmentId: authentication.environment.id,
        projectId: authentication.environment.projectId,
        environmentType: authentication.environment.type,
      });
    }
    return apiCors(request, await downloadPacket(authentication, parsed.data["*"]));
  } catch (error) {
    if (error instanceof Response) return apiCors(request, error);
    throw error;
  }
}
