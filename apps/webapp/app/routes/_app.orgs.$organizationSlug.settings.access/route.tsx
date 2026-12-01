import { BoltIcon, HandRaisedIcon, InformationCircleIcon } from "@heroicons/react/20/solid";
import { useFetcher } from "@remix-run/react";
import type { ReactNode } from "react";
import { useTypedLoaderData } from "remix-typedjson";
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
import { env } from "~/env.server";
import { accessAction, accessLoader, type ToolRowData } from "~/mcp/policy/accessPage.server";
import { areaConfirmation } from "~/utils/mcpConfirmationArea";
import { CONNECTIONS_CURSOR_PARAM } from "~/utils/mcpClient";
import { pageMeta } from "~/utils/pageTitle";
import { canUseRemoteMcp } from "~/v3/canUseRemoteMcp.server";
import { McpAccessSection, Subsection } from "./McpAccessSection";

export const meta = pageMeta("Access");

const accessOptions = { mcpServerEnabled: env.MCP_SERVER_ENABLED, canUseRemoteMcp };

export const loader = accessLoader(accessOptions);

export const action = accessAction(accessOptions);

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
  const { mcpAccess, areas, readOnly } = useTypedLoaderData<typeof loader>();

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
            <McpAccessSection
              {...mcpAccess}
              readOnly={readOnly}
              cursorParam={CONNECTIONS_CURSOR_PARAM}
            />
            <div>
              <Subsection
                title="Tool confirmations"
                description={`Choose which write tools run without the confirmation page. "Don't ask" applies to members' OAuth connections; connections with a personal access token always ask.`}
                info="Permission checks and all safety checks still apply."
              />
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
