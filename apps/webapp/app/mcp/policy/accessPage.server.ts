import { json, redirect } from "@remix-run/server-runtime";
import { typedjson } from "remix-typedjson";
import { z } from "zod";
import { prisma } from "~/db.server";
import { accessPageContext } from "~/mcp/policy/accessContext.server";
import {
  blockMcpClient,
  getMcpOrganizationPolicy,
  listMcpConnections,
  setMcpOrganizationPolicy,
  unblockMcpClient,
  type McpConnectionCursor,
} from "~/mcp/policy/mcpAccess.server";
import { mcpWriteToolCatalogue, type McpWriteToolEntry } from "~/mcp/policy/catalogue.server";
import {
  listToolConfirmationModes,
  setToolConfirmationMode,
  setToolConfirmationModes,
  type McpConfirmationMode,
} from "~/mcp/policy/toolPolicy.server";
import { jsonWithErrorMessage, jsonWithSuccessMessage } from "~/models/message.server";
import { getImpersonationState } from "~/services/impersonation.server";
import { logger } from "~/services/logger.server";
import { requireRecentMfa } from "~/services/mfa/mfaPolicy.server";
import { dashboardAction, dashboardLoader } from "~/services/routeBuilders/dashboardBuilder";
import { CONNECTIONS_CURSOR_PARAM } from "~/utils/mcpClient";
import { organizationPath } from "~/utils/pathBuilder";
import { remoteMcpOpen } from "~/v3/canUseRemoteMcp.server";

export type AccessPageOptions = {
  mcpServerEnabled: boolean;
  canUseRemoteMcp: (organizationId: string) => Promise<boolean>;
  remoteMcpOpen?: () => boolean;
};

const Params = z.object({ organizationSlug: z.string() });

const authorization = { action: "manage", resource: { type: "mfa" } } as const;

const Mode = z.enum(["ask", "skip"]);

const Revision = z.union([z.literal(""), z.string().datetime()]);

const ActionSchema = z.discriminatedUnion("intent", [
  z.object({
    intent: z.literal("setToolConfirmation"),
    tool: z.string(),
    from: Mode,
    to: Mode,
    revision: Revision,
  }),
  z.object({
    intent: z.literal("setAreaConfirmation"),
    area: z.string().min(1),
    to: Mode,
    /** JSON object of tool name to the revision the page showed ("" for no stored row). */
    revisions: z.string(),
  }),
  z.object({
    intent: z.literal("setMcpSwitch"),
    name: z.literal("allowMcp"),
    enabled: z.enum(["true", "false"]),
    revision: Revision,
  }),
  z.object({
    intent: z.literal("blockConnection"),
    oauthClientId: z.string().min(1),
    userId: z.string().min(1),
  }),
  z.object({ intent: z.literal("unblock"), blockId: z.string().min(1) }),
]);

const CONFLICT = "This setting was changed by someone else. Reload and try again.";
const NOT_CONNECTED = "This client is not connected in this organization.";

const context = accessPageContext;

export type ToolRowData = Omit<McpWriteToolEntry, "approval" | "orgConfigurable"> & {
  mode: McpConfirmationMode;
  changedBy?: string;
  changedAt?: Date;
  revision: string;
};

export const accessLoader = ({
  mcpServerEnabled,
  canUseRemoteMcp,
  remoteMcpOpen: isOpen = remoteMcpOpen,
}: AccessPageOptions) =>
  dashboardLoader(
    { params: Params, context, authorization },
    async ({ request, params, context, user }) => {
      const home = organizationPath({ slug: params.organizationSlug });
      if (!mcpServerEnabled || !isOpen()) throw redirect(home);
      if (!context.organizationId) throw new Response("Not Found", { status: 404 });
      if (!(await canUseRemoteMcp(context.organizationId))) throw redirect(home);
      await requireRecentMfa(request, {
        userId: user.id,
        action: "organizationSecurity",
        organizationId: context.organizationId,
      });

      const cursor = parseConnectionCursor(
        new URL(request.url).searchParams.get(CONNECTIONS_CURSOR_PARAM)
      );
      const [modes, policy, connectionPage] = await Promise.all([
        listToolConfirmationModes(context.organizationId),
        getMcpOrganizationPolicy(context.organizationId),
        listMcpConnections(context.organizationId, cursor),
      ]);
      const changerIds = [...new Set([...modes.values()].flatMap((m) => m.updatedById ?? []))];
      const changers = changerIds.length
        ? await prisma.user.findMany({
            // A name only while they are still a member.
            where: {
              // oxlint-disable-next-line trigger-prisma/no-unbounded-list-filter -- at most one id per write tool
              id: { in: changerIds },
              orgMemberships: { some: { organizationId: context.organizationId } },
            },
            select: { id: true, displayName: true, name: true, email: true },
          })
        : [];
      const changerName = new Map(changers.map((u) => [u.id, u.displayName ?? u.name ?? u.email]));

      const rows = switchableTools().map(
        ({ approval: _approval, orgConfigurable: _orgConfigurable, ...entry }): ToolRowData => {
          const stored = modes.get(entry.name);
          return {
            ...entry,
            mode: stored?.mode ?? "ask",
            changedBy: stored?.updatedById ? changerName.get(stored.updatedById) : undefined,
            changedAt: stored?.updatedAt,
            revision: stored?.updatedAt.toISOString() ?? "",
          };
        }
      );
      const areas = groupByArea(rows);

      return typedjson({
        mcpAccess: {
          allowMcp: policy.allowMcp,
          revision: policy.revision?.toISOString() ?? "",
          connections: connectionPage.connections.map(({ block, ...connection }) => ({
            ...connection,
            block: block ? { id: block.id, scope: block.scope } : null,
          })),
          nextCursor: connectionPage.nextCursor
            ? `${connectionPage.nextCursor.userId}:${connectionPage.nextCursor.familyKey}`
            : undefined,
        },
        areas,
        readOnly: (await getImpersonationState(request, user.id)).isImpersonating,
      });
    }
  );

export const accessAction = ({
  mcpServerEnabled,
  canUseRemoteMcp,
  remoteMcpOpen: isOpen = remoteMcpOpen,
}: AccessPageOptions) =>
  dashboardAction(
    { params: Params, context, authorization },
    async ({ request, params, context, user }) => {
      const home = organizationPath({ slug: params.organizationSlug });
      if (!mcpServerEnabled || !isOpen()) throw redirect(home);
      const organizationId = context.organizationId;
      if (!organizationId) throw new Response("Not Found", { status: 404 });
      if (!(await canUseRemoteMcp(organizationId))) throw redirect(home);

      if ((await getImpersonationState(request, user.id)).isImpersonating) {
        return jsonWithErrorMessage(
          { ok: false },
          request,
          "Access settings can't be changed while impersonating."
        );
      }
      await requireRecentMfa(request, {
        userId: user.id,
        action: "organizationSecurity",
        organizationId,
      });

      const parsed = ActionSchema.safeParse(Object.fromEntries(await request.formData()));
      if (!parsed.success) return new Response("Bad Request", { status: 400 });
      const input = parsed.data;

      if (input.intent === "setToolConfirmation") {
        const entry = mcpWriteToolCatalogue().find((e) => e.name === input.tool);
        if (!entry?.orgConfigurable || input.from === input.to) {
          return json(
            { ok: false, tool: input.tool, error: "This tool can't be changed." },
            { status: 400 }
          );
        }
      }

      const areaTools =
        input.intent === "setAreaConfirmation"
          ? areaRevisions(input.area, input.revisions)
          : undefined;
      if (areaTools === null) return new Response("Bad Request", { status: 400 });

      const refused = (error: string) => jsonWithErrorMessage({ ok: false, error }, request, error);
      const saved = (message: string, changes: Record<string, unknown> | null = {}) => {
        if (changes === null) return jsonWithSuccessMessage({ ok: true }, request, message);
        const {
          userId: targetUserId,
          revisions: _revisions,
          ...details
        } = input as typeof input & { userId?: string; revisions?: string };
        logger.info("MCP access settings changed", {
          ...details,
          ...changes,
          targetUserId,
          organizationId,
          actorUserId: user.id,
        });
        return jsonWithSuccessMessage({ ok: true }, request, message);
      };

      switch (input.intent) {
        case "setToolConfirmation": {
          const result = await setToolConfirmationMode({
            organizationId,
            tool: input.tool,
            from: input.from,
            to: input.to,
            revision: input.revision ? new Date(input.revision) : null,
            userId: user.id,
          });
          if (!result.ok) return refused(CONFLICT);
          return saved("Saved.");
        }
        case "setAreaConfirmation": {
          const result = areaTools?.every((t) => t.revision !== undefined)
            ? await setToolConfirmationModes({
                organizationId,
                tools: areaTools.map(({ tool, revision }) => ({
                  tool,
                  revision: revision ?? null,
                })),
                to: input.to,
                userId: user.id,
              })
            : ({ ok: false } as const);
          if (!result.ok) return refused(CONFLICT);
          return saved("Saved.", result.changed.length ? { changedTools: result.changed } : null);
        }
        case "setMcpSwitch": {
          const result = await setMcpOrganizationPolicy({
            organizationId,
            revision: input.revision ? new Date(input.revision) : null,
            changes: { allowMcp: input.enabled === "true" },
            userId: user.id,
          });
          if (!result.ok) return refused(CONFLICT);
          return saved("Saved.");
        }
        case "blockConnection": {
          const result = await blockMcpClient({
            organizationId,
            oauthClientId: input.oauthClientId,
            blockedById: user.id,
            scope: "CONNECTION",
            userId: input.userId,
          });
          if (!result.ok) return refused(result.reason === "conflict" ? CONFLICT : NOT_CONNECTED);
          return saved("Blocked.");
        }
        case "unblock": {
          // The page manages one member's connection; a client-wide block stays in place.
          const connectionBlock = await prisma.mcpClientBlock.findFirst({
            where: { id: input.blockId, organizationId, scope: "CONNECTION" },
            select: { id: true },
          });
          if (!connectionBlock) return refused(CONFLICT);
          const result = await unblockMcpClient({ organizationId, blockId: connectionBlock.id });
          if (!result.ok) return refused(CONFLICT);
          return saved("Unblocked.");
        }
      }
    }
  );

function parseConnectionCursor(value: string | null): McpConnectionCursor | null {
  // A metadata-URL family key contains colons; a user id never does.
  const at = value?.indexOf(":") ?? -1;
  const userId = value?.slice(0, at);
  const familyKey = value?.slice(at + 1);
  return at > 0 && userId && familyKey ? { userId, familyKey } : null;
}

function switchableTools() {
  return mcpWriteToolCatalogue().filter(
    (entry) => entry.approval === "configurable" && entry.orgConfigurable
  );
}

/**
 * The area's switchable tools, from the catalogue, each with the revision the page showed
 * (undefined: the page didn't show it). Null for an unknown area or a malformed list.
 */
function areaRevisions(area: string, posted: string) {
  const Revisions = z.record(z.string(), Revision);
  let shown: z.infer<typeof Revisions>;
  try {
    shown = Revisions.parse(JSON.parse(posted));
  } catch {
    return null;
  }
  const tools = switchableTools().filter((entry) => entry.area === area);
  if (tools.length === 0) return null;
  return tools.map(({ name }) => {
    const revision = Object.hasOwn(shown, name) ? shown[name] : undefined;
    return {
      tool: name,
      revision: revision === undefined ? undefined : revision ? new Date(revision) : null,
    };
  });
}

function groupByArea(rows: ToolRowData[]) {
  const labels = new Map(rows.map((row) => [row.area, row.areaLabel]));
  return [...labels].map(([area, areaLabel]) => ({
    area,
    areaLabel,
    tools: rows.filter((row) => row.area === area),
  }));
}
