import { BoltIcon, HandRaisedIcon, InformationCircleIcon } from "@heroicons/react/20/solid";
import { useFetcher } from "@remix-run/react";
import { json } from "@remix-run/server-runtime";
import type { ReactNode } from "react";
import { typedjson, useTypedLoaderData } from "remix-typedjson";
import { z } from "zod";
import { InlineCode } from "~/components/code/InlineCode";
import { PageBody, PageContainer } from "~/components/layout/AppLayout";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "~/components/primitives/Accordion";
import { Callout } from "~/components/primitives/Callout";
import { DateTime } from "~/components/primitives/DateTime";
import { NavBar, PageTitle } from "~/components/primitives/PageHeader";
import { SimpleTooltip } from "~/components/primitives/Tooltip";
import { Paragraph } from "~/components/primitives/Paragraph";
import { SegmentedToggle } from "~/components/primitives/SegmentedToggle";
import {
  SettingsContainer,
  SettingsHeader,
  SettingsRow,
  SettingsRowTitle,
  SettingsSection,
} from "~/components/primitives/SettingsLayout";
import { prisma } from "~/db.server";
import { env } from "~/env.server";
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
import { areaConfirmation } from "~/utils/mcpConfirmationArea";
import { pageMeta } from "~/utils/pageTitle";
import { McpAccessSection, Subsection } from "./McpAccessSection";

export const meta = pageMeta("Access");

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

type ToolRowData = Omit<McpWriteToolEntry, "approval" | "orgConfigurable"> & {
  mode: McpConfirmationMode;
  changedBy?: string;
  changedAt?: Date;
  revision: string;
};

export const loader = dashboardLoader(
  { params: Params, context, authorization },
  async ({ request, context, user }) => {
    if (!context.organizationId) throw new Response("Not Found", { status: 404 });
    await requireRecentMfa(request, {
      userId: user.id,
      action: "organizationSecurity",
      organizationId: context.organizationId,
    });

    const cursor = parseConnectionCursor(new URL(request.url).searchParams.get(CURSOR_PARAM));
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
          ? `${connectionPage.nextCursor.userId}:${connectionPage.nextCursor.oauthClientId}`
          : undefined,
      },
      areas,
      mcpEnabled: env.MCP_SERVER_ENABLED,
      readOnly: (await getImpersonationState(request, user.id)).isImpersonating,
    });
  }
);

export const action = dashboardAction(
  { params: Params, context, authorization },
  async ({ request, context, user }) => {
    const organizationId = context.organizationId;
    if (!organizationId) throw new Response("Not Found", { status: 404 });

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
              tools: areaTools.map(({ tool, revision }) => ({ tool, revision: revision ?? null })),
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

const CURSOR_PARAM = "connections";

function parseConnectionCursor(value: string | null): McpConnectionCursor | null {
  const [userId, oauthClientId, ...rest] = value?.split(":") ?? [];
  return userId && oauthClientId && rest.length === 0 ? { userId, oauthClientId } : null;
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

const SEGMENTS = [
  { value: "ask" as const, label: "Ask every time", icon: <HandRaisedIcon className="size-3" /> },
  {
    value: "skip" as const,
    label: "Don't ask",
    icon: <BoltIcon className="size-3" />,
    tone: "warning" as const,
  },
];

export default function Page() {
  const { mcpAccess, areas, mcpEnabled, readOnly } = useTypedLoaderData<typeof loader>();

  return (
    <PageContainer>
      <NavBar>
        <PageTitle title="Access" />
      </NavBar>
      <PageBody scrollable={true}>
        <SettingsContainer className="max-w-[60rem]">
          <PageSection
            title="MCP server"
            description="Control how members of this organization use the remote MCP server."
          >
            <McpAccessSection {...mcpAccess} readOnly={readOnly} cursorParam={CURSOR_PARAM} />
            <div>
              <Subsection
                title="Tool confirmations"
                description={`Choose which write tools run without the confirmation page. "Don't ask" applies to members' OAuth connections; connections with a personal access token always ask.`}
                info="Permission checks and all safety checks still apply."
              />
              {!mcpEnabled && (
                <Callout variant="info" className="mt-4">
                  The MCP server is turned off for this installation. These settings apply once it's
                  turned on.
                </Callout>
              )}
              {readOnly && (
                <Callout variant="info" className="mt-4">
                  You're impersonating this organization, so these settings are read-only.
                </Callout>
              )}
              <Accordion type="multiple" className="mt-4 flex flex-col gap-2">
                {areas.map((area) => (
                  <AreaSection key={area.area} {...area} readOnly={readOnly} />
                ))}
              </Accordion>
            </div>
          </PageSection>
        </SettingsContainer>
      </PageBody>
    </PageContainer>
  );
}

/** A top-level part of the page; later parts sit beside it. */
function PageSection({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children: ReactNode;
}) {
  return (
    <SettingsSection>
      <SettingsHeader title={title} description={description} />
      {children}
    </SettingsSection>
  );
}

// SettingsRowDescription's text style, as a span: the area header sits inside a button.
const ROW_HINT = "font-sans text-xs font-medium text-text-dimmed";

function AreaSection({
  area,
  areaLabel,
  tools,
  readOnly,
}: {
  area: string;
  areaLabel: string;
  tools: ToolRowData[];
  readOnly: boolean;
}) {
  const fetcher = useFetcher<typeof action>();
  const { shown, exceptions } = areaConfirmation(tools);
  const exceptionTone = shown === "ask" ? "text-warning" : "text-text-bright";
  const revisions = JSON.stringify(Object.fromEntries(tools.map((t) => [t.name, t.revision])));

  return (
    <AccordionItem value={area}>
      {tools.map((tool) => (
        <KeepToolFetcher key={tool.name} tool={tool.name} />
      ))}
      <div className="grid grid-cols-[1fr_auto] items-center">
        <AccordionTrigger>
          <span className="flex flex-col items-start gap-0.5 text-left">
            <SettingsRowTitle>{areaLabel}</SettingsRowTitle>
            <span className={ROW_HINT}>
              {tools.length} {tools.length === 1 ? "tool" : "tools"}
            </span>
            {exceptions.length > 0 && (
              <span className={ROW_HINT}>
                Except:{" "}
                {exceptions.map((title, i) => (
                  <span key={title}>
                    {i > 0 && ", "}
                    <span className={exceptionTone}>{title}</span>
                  </span>
                ))}
              </span>
            )}
          </span>
        </AccordionTrigger>
        <div className="px-3">
          <SegmentedToggle
            segments={SEGMENTS.map((s) => ({
              ...s,
              ariaLabel: `${areaLabel}, the ${tools.length} tools listed: ${s.label}`,
            }))}
            value={shown}
            reselectable={exceptions.length > 0}
            manualActivation
            ariaLabel={`${areaLabel}, the ${tools.length} tools listed`}
            disabled={readOnly || fetcher.state !== "idle"}
            onChange={(to) =>
              fetcher.submit(
                { intent: "setAreaConfirmation", area, to, revisions },
                { method: "post" }
              )
            }
          />
        </div>
      </div>
      <AccordionContent className="py-0">
        {tools.map((tool) => (
          <ToolRow key={tool.name} tool={tool} readOnly={readOnly} />
        ))}
      </AccordionContent>
    </AccordionItem>
  );
}

const toolFetcherKey = (tool: string) => `mcp-tool-confirmation:${tool}`;

// Holds a row's fetcher while the area is collapsed, so a save in flight isn't aborted.
function KeepToolFetcher({ tool }: { tool: string }) {
  useFetcher({ key: toolFetcherKey(tool) });
  return null;
}

function ToolRow({ tool, readOnly }: { tool: ToolRowData; readOnly: boolean }) {
  const fetcher = useFetcher<typeof action>({ key: toolFetcherKey(tool.name) });
  const mode = tool.mode;
  const error =
    fetcher.state === "idle" && fetcher.data && "error" in fetcher.data
      ? fetcher.data.error
      : undefined;

  return (
    <SettingsRow
      className="group/tool"
      action={
        <SegmentedToggle
          segments={SEGMENTS.map((s) => ({ ...s, ariaLabel: `${tool.title}: ${s.label}` }))}
          value={mode}
          ariaLabel={`${tool.title} confirmation`}
          disabled={readOnly || fetcher.state !== "idle"}
          onChange={(to) =>
            fetcher.submit(
              {
                intent: "setToolConfirmation",
                tool: tool.name,
                from: mode,
                to,
                revision: tool.revision,
              },
              { method: "post" }
            )
          }
        />
      }
    >
      <div className="flex-1 space-y-0.5">
        <div className="flex flex-wrap items-center gap-2">
          <SettingsRowTitle>{tool.title}</SettingsRowTitle>
          <InlineCode variant="extra-extra-small">{tool.name}</InlineCode>
          {tool.changedAt && (
            <span className="opacity-0 transition-opacity focus-within:opacity-100 group-hover/tool:opacity-100 group-focus-within/tool:opacity-100">
              <SimpleTooltip
                tabbable
                asChild
                button={
                  <button type="button" aria-label="Last change" className="h-fit">
                    <InformationCircleIcon className="size-3.5 text-text-dimmed" />
                  </button>
                }
                content={
                  <>
                    Last changed {tool.changedBy ? `by ${tool.changedBy} ` : ""}on{" "}
                    <DateTime date={tool.changedAt} includeTime={false} />
                  </>
                }
              />
            </span>
          )}
        </div>
        {error && (
          <Paragraph variant="extra-small" className="text-error">
            {error}
          </Paragraph>
        )}
      </div>
    </SettingsRow>
  );
}
