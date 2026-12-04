import { json } from "@remix-run/server-runtime";
import { attemptKey } from "@trigger.dev/core/v3";
import type { RbacResource, RbacSubject } from "@trigger.dev/plugins";
import { z } from "zod";
import type {
  ApiAuthenticationResultSuccess,
  AuthenticatedEnvironment,
} from "~/services/apiAuth.server";
import { anyResource, createActionApiRoute } from "~/services/routeBuilders/apiBuilder.server";
import {
  formatStorageUri,
  generatePresignedUrl,
  inEnvironmentNamespace,
  isPacketPathUnder,
  jsonPacketPresignFailure,
  packetPathOwnership,
  parseStorageUri,
} from "~/v3/objectStore.server";

export const STORED_PAYLOAD_FORBIDDEN_ERROR =
  "Stored payloads require an unrestricted private API key or a payload this credential uploaded";

/**
 * Object-store prefix a scoped credential's packet uploads (offloaded trigger payloads and task
 * outputs alike) land under, so a pointer proves who uploaded it. Unrestricted credentials upload
 * wherever they ask and get undefined.
 */
function scopedPacketNamespace(subject: RbacSubject): string | undefined {
  if (subject.type === "runToken") return `uploads/run/${subject.runId}`;
  if (subject.type === "apiKey" && subject.restricted) return `uploads/key/${subject.apiKeyId}`;
  return undefined;
}

/**
 * Which stored-payload pointers a credential may submit when triggering. A scoped credential
 * (run token, restricted key) may only reference its own uploads, so it cannot create a run
 * that reads another run's payload or output, nor replay a pointer it learned elsewhere. No
 * credential may reference another development environment's packets.
 */
export function storedPayloadPointerPolicy(
  subject: RbacSubject,
  environment: AuthenticatedEnvironment
): (pointer: unknown) => boolean {
  if (subject.type === "publicJWT") return () => false;
  const namespace = scopedPacketNamespace(subject);
  if (!namespace) return (pointer) => packetPathOwnership(pointer, environment) !== "other";
  const prefix = inEnvironmentNamespace(namespace, environment);
  return (pointer) => isPacketPathUnder(pointer, prefix);
}

export const PacketParamsSchema = z.object({
  "*": z.string(),
});

/**
 * Raw access to a packet by its pointer. Development packets written before environment namespaces
 * sit in a prefix every member's environment shares, so only an unrestricted key reaches those,
 * unless the caller already proved it may read the run the pointer came from.
 */
export function assertPacketNamespaceAccess(
  authentication: ApiAuthenticationResultSuccess,
  pointer: string,
  { allowShared = false } = {}
): void {
  const ownership = packetPathOwnership(pointer, authentication.environment);
  if (ownership === "own") return;
  if (
    ownership === "shared" &&
    (allowShared || (authentication.type === "PRIVATE" && !authentication.environmentScoped))
  ) {
    return;
  }
  throw json(
    {
      error:
        ownership === "other"
          ? "This packet belongs to another environment."
          : "This development packet requires an unrestricted API key.",
    },
    { status: 403 }
  );
}

export function packetUploadResources(filename: string): RbacResource[] {
  const resources: RbacResource[] = [{ type: "packets" }];
  const { path } = parseStorageUri(filename);
  const output = /^(run_[A-Za-z0-9_-]+)-[1-9]\d*\/output\.[a-z0-9]+$/.exec(path);
  if (output && output[0] === path) {
    resources.push({ type: "runs", id: output[1] });
  }
  return resources;
}

export function createPacketUploadRoute({ forceNoPrefix = false } = {}) {
  return createActionApiRoute(
    {
      params: PacketParamsSchema,
      method: "PUT",
      findResource: async (params, _authentication, _searchParams, subject) => {
        const filename = params["*"];
        const resources = packetUploadResources(filename);
        if (!forceNoPrefix && subject.type === "runToken") {
          const attempt = attemptKey({
            run: { id: subject.runId },
            attempt: { number: subject.attemptNumber },
          });
          // Match the SDK's result filenames exactly, without accepting storage URI or path aliases.
          if (filename === `${attempt}/output.json` || filename === `${attempt}/output.txt`) {
            resources.push({ type: "runOutputs", id: subject.runId });
          }
        }
        return resources;
      },
      authorization: {
        action: "write",
        resource: (_params, _query, _headers, _body, resources) => anyResource(resources ?? []),
      },
    },
    async ({ params, authentication, subject }) => {
      const { protocol, path } = parseStorageUri(params["*"]);
      const namespace = scopedPacketNamespace(subject);
      // The legacy route returns no storagePath, so a relocated upload could never be referenced.
      if (forceNoPrefix && namespace) {
        return json(
          { error: "Scoped credentials must upload packets via /api/v2/packets; upgrade the SDK" },
          { status: 400 }
        );
      }
      const scopedPath = namespace ? `${namespace}/${path}` : path;
      const filename = formatStorageUri(
        forceNoPrefix ? scopedPath : inEnvironmentNamespace(scopedPath, authentication.environment),
        protocol
      );
      assertPacketNamespaceAccess(authentication, filename);
      const signed = await generatePresignedUrl(
        authentication.environment.project.externalRef,
        authentication.environment.slug,
        filename,
        "PUT",
        { forceNoPrefix }
      );

      if (!signed.success) {
        return jsonPacketPresignFailure(signed);
      }

      if (!forceNoPrefix && signed.storagePath === undefined) {
        return json({ error: "Failed to resolve storage path for packet upload" }, { status: 500 });
      }

      return json(
        forceNoPrefix
          ? { presignedUrl: signed.url }
          : { presignedUrl: signed.url, storagePath: signed.storagePath }
      );
    }
  );
}
