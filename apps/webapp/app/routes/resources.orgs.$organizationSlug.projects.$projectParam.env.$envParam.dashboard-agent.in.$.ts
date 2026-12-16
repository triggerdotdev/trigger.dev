import { type ActionFunctionArgs, json } from "@remix-run/server-runtime";
import { parseAlertCreationDraft } from "@internal/dashboard-agent-contracts";
import {
  checkMessageParts,
  declaredBodyBytes,
  exceedsMessageBodyBytes,
  hasOnlyTextParts,
  MAX_MESSAGE_BODY_BYTES,
  MESSAGE_TOO_LARGE_CODE,
  MESSAGE_TOO_LARGE_ERROR,
  UNSUPPORTED_MESSAGE_PART_CODE,
  UNSUPPORTED_MESSAGE_PART_ERROR,
} from "~/components/dashboard-agent/message-limits";
import { MESSAGE_QUOTA_REACHED_ERROR } from "~/components/dashboard-agent/message-quota";
import { getChatScope } from "@internal/dashboard-agent-db";
import { findProjectWithOrgFlagsBySlug } from "~/models/project.server";
import { findEnvironmentBySlug } from "~/models/runtimeEnvironment.server";
import {
  dashboardAgentApiOrigin,
  dashboardAgentUserApiOrigin,
  mintDashboardAgentAppendToken,
  mintDashboardAgentUserActorToken,
  resolveDashboardAgentRepoSnapshot,
} from "~/services/dashboardAgent.server";
import { dashboardAgentEnvironmentAddress } from "~/services/dashboardAgentEnvironmentAddress.server";
import { dashboardAgentDb } from "~/services/dashboardAgentDb.server";
import { wellFormMessageText } from "~/services/dashboardAgentMessageText.server";
import {
  agentTurnCountsAgainstQuota,
  isDashboardAgentQuotaEnabled,
  recordAgentMessageSent,
  resolveAgentMessageQuota,
} from "~/services/dashboardAgentQuota.server";
import { logger } from "~/services/logger.server";
import { getImpersonatorUserId, requireUser } from "~/services/session.server";
import { stringifyPayload } from "~/runEngine/concerns/payloads.server";
import { readBoundedBodyText } from "~/utils/boundedRequestBody.server";
import { EnvironmentParamSchema } from "~/utils/pathBuilder";
import { canAccessDashboardAgent } from "~/v3/canAccessDashboardAgent.server";
import { canUseAlertsList } from "~/v3/canUseAlertsList.server";
import { ServiceValidationError } from "~/v3/services/common.server";
import { orgFlags } from "~/v3/featureFlags.server";

// Same-origin proxy for the chat append request. It mints a read-only delegated token scoped
// to the environment in this URL, so the token never reaches the browser. The browser's token
// is read-only: the append upstream is signed with a token minted here.

const FORWARDED_HEADERS = ["content-type", "x-part-id", "x-trigger-source", "x-trigger-branch"];

// The only turn metadata a browser may set: everything else the agent reads is injected
// server-side. A whitelist — a new clientData field is server-owned until listed here on purpose.
// `repoSnapshot` is the dangerous one to smuggle past this: its `tarballUrl` is fetched and
// extracted on the agent worker, so a client-supplied one is SSRF from inside the worker
// network plus an attacker-controlled untar.
const CLIENT_METADATA_KEYS = ["currentPage", "pageContext", "alertDraft"] as const;

// The one upstream path the SDK sends through this proxy. The id group is the
// server-minted shape: `chat_<nanoid>` and `chat_<sha256 prefix>`.
const UPSTREAM_PATH = /^realtime\/v1\/sessions\/([A-Za-z0-9_-]+)\/in\/append$/;

export function pickAgentClientMetadata(
  metadata: Record<string, unknown> | undefined
): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  if (!metadata) return picked;
  for (const key of CLIENT_METADATA_KEYS) {
    if (metadata[key] !== undefined) picked[key] = metadata[key];
  }
  if (picked.alertDraft !== undefined) {
    const draft = parseAlertCreationDraft(picked.alertDraft);
    if (draft) picked.alertDraft = draft;
    else delete picked.alertDraft;
  }
  return picked;
}

export function withChatScope(
  picked: Record<string, unknown>,
  chat: { kind: string | null; metadata: Record<string, unknown>; alertCreated?: boolean }
): Record<string, unknown> {
  // A created card ends the wizard: later turns get the normal tool set.
  if (chat.kind !== "alert_creation" || chat.alertCreated) return picked;
  const stored = pickAgentClientMetadata(
    (chat.metadata.context as Record<string, unknown> | undefined) ?? {}
  );
  return {
    ...picked,
    toolScope: "alert_creation",
    ...(picked.alertDraft === undefined && stored.alertDraft !== undefined
      ? { alertDraft: stored.alertDraft }
      : {}),
  };
}

function unsupportedPart() {
  return json(
    { error: UNSUPPORTED_MESSAGE_PART_ERROR, code: UNSUPPORTED_MESSAGE_PART_CODE },
    { status: 400 }
  );
}

function tooLarge() {
  return json({ error: MESSAGE_TOO_LARGE_ERROR, code: MESSAGE_TOO_LARGE_CODE }, { status: 413 });
}

export async function action({ request, params }: ActionFunctionArgs) {
  const user = await requireUser(request);
  const actingUserId = user.isImpersonating ? await getImpersonatorUserId(request) : undefined;
  const { organizationSlug, projectParam, envParam } = EnvironmentParamSchema.parse(params);

  if (
    !(await canAccessDashboardAgent({
      userId: user.id,
      isAdmin: user.admin,
      session: { request, user, organization: { slug: organizationSlug } },
    }))
  ) {
    return json({ error: "Not found" }, { status: 404 });
  }

  // The declared size is refused before any lookup. It is advisory, so the read below is
  // bounded too: without it a chunked body would be buffered whole before being refused.
  if (exceedsMessageBodyBytes(declaredBodyBytes(request.headers))) {
    return tooLarge();
  }

  const project = await findProjectWithOrgFlagsBySlug(organizationSlug, projectParam, user.id);
  if (!project) return json({ error: "Project not found" }, { status: 404 });

  // The SDK builds the upstream path (`realtime/v1/sessions/{chatId}/in/append`); it arrives
  // here as the splat, already URL-decoded. Anything else is refused and the URL is rebuilt
  // from the captured chat id — a `..` in the splat would otherwise reach a chat other than
  // the one authorized below.
  const upstreamPath = params["*"];
  const upstream = upstreamPath ? UPSTREAM_PATH.exec(upstreamPath) : null;
  if (!upstream) return json({ error: "Not found" }, { status: 404 });
  const chatId = upstream[1];

  const apiOrigin = dashboardAgentApiOrigin();
  const userApiOrigin = dashboardAgentUserApiOrigin();
  const url = new URL(request.url);
  const upstreamUrl = `${apiOrigin.replace(
    /\/$/,
    ""
  )}/realtime/v1/sessions/${chatId}/in/append${url.search}`;

  // Membership-scoped: `(projectId, slug)` is not unique because every developer has their own
  // dev row, and a token must never be minted for someone else's environment — or for none.
  const runtimeEnv = await findEnvironmentBySlug(project.id, envParam, user.id);
  if (!runtimeEnv) return json({ error: "Environment not found" }, { status: 404 });
  const environmentAddress = dashboardAgentEnvironmentAddress(runtimeEnv);

  const chat = await getChatScope(dashboardAgentDb, {
    chatId,
    userId: user.id,
    actingUserId,
    organizationId: project.organizationId,
  });
  if (!chat) return json({ error: "Chat not found" }, { status: 404 });
  // Every turn replays the stored history, and a chat pinned to an older agent version would
  // still download a URL part kept there. Such a chat takes no more turns.
  if (chat.hasNonTextUserParts) return unsupportedPart();

  // Null without a connected GitHub repo, and the agent stays in assistant mode.
  const repoSnapshot = await resolveDashboardAgentRepoSnapshot(project.id);

  const read = await readBoundedBodyText(request, MAX_MESSAGE_BODY_BYTES);
  if (!read.ok) return tooLarge();

  const raw = read.text;
  let body = raw;
  type AgentTurn = {
    kind?: string;
    payload?: {
      chatId?: string;
      trigger?: string;
      metadata?: Record<string, unknown>;
      message?: { parts?: unknown };
    };
  };
  let parsed: AgentTurn | undefined;
  try {
    parsed = JSON.parse(raw) as AgentTurn;
  } catch {
    parsed = undefined;
  }
  // The browser sends only messages and stops, always as JSON. Head-start signals come from
  // the server directly, so anything else is refused rather than forwarded unread.
  if (
    !parsed ||
    typeof parsed !== "object" ||
    (parsed.kind !== "message" && parsed.kind !== "stop")
  ) {
    return json({ error: "Invalid request" }, { status: 400 });
  }

  // Hoisted so it is visible after the fetch: quota is charged only once the send succeeds.
  let countsAgainstQuota = false;

  if (parsed) {
    // Actions are placed by the server only, and this proxy is the one path a browser
    // can reach `.in` through.
    if (parsed.payload?.trigger === "action") {
      return json({ error: "Not allowed" }, { status: 403 });
    }
    if (parsed.kind === "message" && parsed.payload) {
      // A body under the byte cap can still be one huge part or hundreds of small ones.
      if (checkMessageParts(parsed.payload.message?.parts) !== null) {
        return tooLarge();
      }
      if (!hasOnlyTextParts(parsed.payload.message?.parts)) {
        return unsupportedPart();
      }

      wellFormMessageText(parsed.payload.message?.parts);

      // Only a real user message consumes quota; action turns were refused above.
      countsAgainstQuota = agentTurnCountsAgainstQuota(parsed);
      if (countsAgainstQuota && !actingUserId && isDashboardAgentQuotaEnabled()) {
        const quota = await resolveAgentMessageQuota(dashboardAgentDb, {
          organizationId: project.organizationId,
        });
        if (quota?.reached) {
          return json({ error: MESSAGE_QUOTA_REACHED_ERROR, limit: quota.limit }, { status: 403 });
        }
      }

      const alertsEnabled =
        !actingUserId &&
        (await canUseAlertsList({
          userId: user.id,
          orgFeatureFlags: (orgFlags(project.organization) as Record<string, unknown>) ?? {},
        }));

      let userActorToken: string;
      try {
        userActorToken = await mintDashboardAgentUserActorToken(user.id, {
          environmentId: runtimeEnv.id,
          ...(alertsEnabled ? { alertWrites: { request } } : {}),
        });
      } catch (error) {
        if (error instanceof Response) throw error;
        logger.error("Dashboard agent in-proxy could not mint a token", {
          error,
          upstreamPath,
          organizationSlug,
        });
        return json({ error: "The dashboard agent couldn't send that message." }, { status: 500 });
      }

      parsed.payload.metadata = {
        ...withChatScope(pickAgentClientMetadata(parsed.payload.metadata), chat),
        alertsEnabled,
        userActorToken,
        apiOrigin: userApiOrigin,
        projectRef: project.externalRef,
        // Server-owned: the eval opt-out and every tenancy check key on these.
        organizationId: project.organizationId,
        userId: user.id,
        projectId: project.id,
        // `(projectId, slug)` isn't unique (dev is per-member), so anything addressing
        // one environment row uses this id. The address is for name-addressed tools.
        environmentId: runtimeEnv.id,
        ...environmentAddress,
        ...(repoSnapshot ? { repoSnapshot } : {}),
      };
      // The agent keys its session and history on this, so it is the chat checked above.
      parsed.payload.chatId = chatId;
      try {
        body = stringifyPayload(parsed, "Message is too deeply nested to send");
      } catch (error) {
        if (!(error instanceof ServiceValidationError)) throw error;
        return json({ error: error.message }, { status: 400 });
      }
    }
  }

  const headers = new Headers();
  for (const name of FORWARDED_HEADERS) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }

  try {
    headers.set("authorization", `Bearer ${await mintDashboardAgentAppendToken(chatId)}`);
    const upstream = await fetch(upstreamUrl, { method: "POST", headers, body });
    const text = await upstream.text();
    // Charge quota only for a delivered message: a non-2xx upstream (or a throw below)
    // must not burn a send that never reached the agent.
    if (countsAgainstQuota && !actingUserId && upstream.ok && isDashboardAgentQuotaEnabled()) {
      await recordAgentMessageSent(dashboardAgentDb, {
        organizationId: project.organizationId,
      });
    }
    return new Response(text, {
      status: upstream.status,
      headers: { "content-type": upstream.headers.get("content-type") ?? "application/json" },
    });
  } catch (error) {
    if (error instanceof Response) throw error;
    logger.error("Dashboard agent in-proxy failed", { error, upstreamPath, organizationSlug });
    return json({ error: "The dashboard agent couldn't reach the run." }, { status: 502 });
  }
}
