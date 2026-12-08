import { json } from "@remix-run/server-runtime";
import { z } from "zod";
import { $replica } from "~/db.server";
import { chatSnapshotStorageKey } from "~/services/realtime/chatSnapshot.server";
import { resolveSessionByIdOrExternalId } from "~/services/realtime/sessions.server";
import {
  anyResource,
  createActionApiRoute,
  createLoaderApiRoute,
} from "~/services/routeBuilders/apiBuilder.server";
import type { RbacResource, RbacSubject } from "@trigger.dev/plugins";
import type { ApiAuthenticationResultSuccess } from "~/services/apiAuth.server";
import {
  acceptsSandboxedAgentGrants,
  sandboxedAgentGrantResource,
} from "~/services/realtime/sandboxedAgentGrants.server";
import { generatePresignedUrl } from "~/v3/objectStore.server";

const ParamsSchema = z.object({
  sessionId: z.string(),
});

type SnapshotSession = NonNullable<Awaited<ReturnType<typeof resolveSessionByIdOrExternalId>>>;

const routeConfig = {
  params: ParamsSchema,
  corsStrategy: "all" as const,
  findResource: async (
    params: z.infer<typeof ParamsSchema>,
    auth: ApiAuthenticationResultSuccess,
    _searchParams: undefined,
    subject: RbacSubject
  ) => {
    const session = await resolveSessionByIdOrExternalId(
      $replica,
      auth.environment.id,
      params.sessionId
    );
    return session
      ? {
          session,
          sandboxedAgent: acceptsSandboxedAgentGrants(subject, auth),
        }
      : null;
  },
};

// Authorize against the union of the URL form, friendlyId, and externalId —
// same shape as the sibling session routes. Without an authorization block
// the route builder skips scope checks entirely, so any session-scoped JWT
// in the environment could presign URLs for any other session's snapshot.
// A sandbox run token may also hold `sessionSnapshots` for the session it was started for.
function sessionResource(
  paramId: string,
  resource: { session: SnapshotSession; sandboxedAgent: boolean } | null | undefined
) {
  const ids = new Set<string>([paramId]);
  const session = resource?.session;
  if (session) {
    ids.add(session.friendlyId);
    if (session.externalId) ids.add(session.externalId);
  }
  const resources: RbacResource[] = [...ids].map((id) => ({ type: "sessions", id }));
  if (session && resource.sandboxedAgent) {
    resources.push(sandboxedAgentGrantResource("sessionSnapshots", session));
  }
  return anyResource(resources);
}

const route = createActionApiRoute(
  {
    ...routeConfig,
    method: "PUT",
    allowJWT: false,
    authorization: {
      action: "write",
      resource: (params, _, __, ___, resource) => sessionResource(params.sessionId, resource),
    },
  },
  async ({ authentication, resource }) => {
    const session = resource?.session;
    if (!session) {
      return json({ error: "Session not found" }, { status: 404 });
    }

    const signed = await generatePresignedUrl(
      authentication.environment.project.externalRef,
      authentication.environment.slug,
      chatSnapshotStorageKey(session),
      "PUT"
    );
    if (!signed.success) {
      return json({ error: `Failed to generate presigned URL: ${signed.error}` }, { status: 500 });
    }

    return json({ presignedUrl: signed.url });
  }
);

export const loader = createLoaderApiRoute(
  {
    ...routeConfig,
    allowJWT: false,
    authorization: {
      action: "read",
      resource: (resource, params) => sessionResource(params.sessionId, resource),
    },
  },
  async ({ authentication, resource }) => {
    const session = resource?.session;
    if (!session) {
      return json({ error: "Session not found" }, { status: 404 });
    }

    const signed = await generatePresignedUrl(
      authentication.environment.project.externalRef,
      authentication.environment.slug,
      chatSnapshotStorageKey(session),
      "GET"
    );
    if (!signed.success) {
      return json({ error: `Failed to generate presigned URL: ${signed.error}` }, { status: 500 });
    }

    return json({ presignedUrl: signed.url });
  }
);

export const action = route.action;
