import { useFetcher, useLocation } from "@remix-run/react";
import type { ReactNode } from "react";
import { Button, LinkButton } from "~/components/primitives/Buttons";
import { DateTime } from "~/components/primitives/DateTime";
import { Paragraph } from "~/components/primitives/Paragraph";
import { InformationCircleIcon } from "@heroicons/react/20/solid";
import { SimpleTooltip } from "~/components/primitives/Tooltip";
import {
  SETTINGS_SECTION_GAP,
  SettingsHeader,
  SettingsRow,
} from "~/components/primitives/SettingsLayout";
import { Switch } from "~/components/primitives/Switch";
import { TextLink } from "~/components/primitives/TextLink";
import { docsPath } from "~/utils/pathBuilder";
import {
  Table,
  TableBlankRow,
  TableBody,
  TableCell,
  TableHeader,
  TableHeaderCell,
  TableRow,
} from "~/components/primitives/Table";
import type { McpConnectionListItem } from "~/mcp/policy/mcpAccess.server";
import { mcpClientName } from "~/utils/mcpClient";

type Connection = Omit<McpConnectionListItem, "block"> & {
  block: { id: string; scope: "CONNECTION" | "ORGANIZATION_CLIENT" } | null;
};

type Props = {
  allowMcp: boolean;
  revision: string;
  connections: Connection[];
  nextCursor?: string;
  cursorParam: string;
  readOnly: boolean;
};

export function McpAccessSection({
  allowMcp,
  revision,
  connections,
  nextCursor,
  cursorParam,
  readOnly,
}: Props) {
  return (
    <>
      <AllowMcpRow enabled={allowMcp} revision={revision} readOnly={readOnly} />

      <div>
        <Subsection
          title="Member connections"
          description="AI tools connected by your members. Blocking a tool prevents it from making calls in this organization, even if reconnected."
          info="Tools connecting under a different name or address are treated as new tools."
          action={<ForwardPagination nextCursor={nextCursor} cursorParam={cursorParam} />}
        />
        <Table showTopBorder={false}>
          <TableHeader>
            <TableRow>
              <TableHeaderCell>Member</TableHeaderCell>
              <TableHeaderCell>Client</TableHeaderCell>
              <TableHeaderCell>State</TableHeaderCell>
              <TableHeaderCell hiddenLabel>Actions</TableHeaderCell>
            </TableRow>
          </TableHeader>
          <TableBody>
            {connections.length > 0 ? (
              connections.map((connection) => (
                <ConnectionRow
                  key={`${connection.userId}:${connection.oauthClientId}`}
                  connection={connection}
                  readOnly={readOnly}
                />
              ))
            ) : (
              <TableBlankRow colSpan={4}>
                <Paragraph variant="small" className="py-4 text-center">
                  No members have connected an MCP client.
                </Paragraph>
              </TableBlankRow>
            )}
          </TableBody>
        </Table>
      </div>
    </>
  );
}

function InfoTip({ label, content }: { label: string; content: ReactNode }) {
  return (
    <SimpleTooltip
      tabbable
      asChild
      delayDuration={0}
      button={
        <button type="button" aria-label={label} className="h-fit">
          <InformationCircleIcon className="size-3.5 text-text-dimmed" />
        </button>
      }
      content={content}
      className="max-w-lg"
    />
  );
}

/** A heading inside a page section: one step below the section heading, above the rows. */
export function Subsection({
  title,
  description,
  info,
  action,
}: {
  title: string;
  description?: ReactNode;
  /** Shown in a tooltip on an info icon next to the title. */
  info?: string;
  action?: ReactNode;
}) {
  return (
    <SettingsHeader
      className={SETTINGS_SECTION_GAP}
      title={
        <span className="flex items-center gap-1.5">
          {title}
          {info && <InfoTip label={info} content={info} />}
        </span>
      }
      description={description}
      action={action}
    />
  );
}

const ALLOW_MCP_TITLE = "Allow remote MCP access";

function AllowMcpRow({
  enabled,
  revision,
  readOnly,
}: {
  enabled: boolean;
  revision: string;
  readOnly: boolean;
}) {
  const fetcher = useFetcher();
  return (
    <SettingsRow
      size="sm"
      className="min-h-16"
      title={
        <>
          {ALLOW_MCP_TITLE}
          <InfoTip
            label={ALLOW_MCP_TITLE}
            content={
              "When off, every call to the remote MCP server in this organization is refused. The local trigger MCP server uses the API with a personal access token and is not affected."
            }
          />
        </>
      }
      description={
        <>
          AI clients your members connect can read your project data.{" "}
          <TextLink href={docsPath("mcp-remote#data-access-and-privacy")} target="_blank">
            Learn more
          </TextLink>
        </>
      }
      action={
        <Switch
          variant="minimal/medium"
          className="cursor-pointer disabled:cursor-not-allowed"
          aria-label={ALLOW_MCP_TITLE}
          checked={enabled}
          disabled={readOnly || fetcher.state !== "idle"}
          onCheckedChange={(checked) =>
            fetcher.submit(
              { intent: "setMcpSwitch", name: "allowMcp", enabled: String(checked), revision },
              { method: "post" }
            )
          }
        />
      }
    />
  );
}

function ClientLabel({
  client,
}: {
  client: { displayName: string | null; selfReportedName: string | null };
}) {
  const { name, selfReported } = mcpClientName(client);
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      {name ? (
        <span className="max-w-[16rem] truncate text-text-bright" title={name}>
          {name}
        </span>
      ) : (
        <span>Unnamed client</span>
      )}
      {selfReported ? (
        <InfoTip label="Name provided by the client" content="Name provided by the client" />
      ) : null}
    </span>
  );
}

function ConnectionRow({ connection, readOnly }: { connection: Connection; readOnly: boolean }) {
  const { block } = connection;
  return (
    <TableRow>
      <TableCell>
        {connection.isMember ? (
          <span className="flex flex-col">
            <span>{connection.userName ?? connection.userEmail}</span>
            {connection.userName ? (
              <span className="text-xs text-text-dimmed">{connection.userEmail}</span>
            ) : null}
          </span>
        ) : (
          <span className="text-text-dimmed">No longer a member</span>
        )}
      </TableCell>
      <TableCell>
        <span className="flex flex-col">
          <ClientLabel
            client={{
              displayName: connection.clientDisplayName,
              selfReportedName: connection.clientSelfReportedName,
            }}
          />
          {connection.firstConnectedAt ? (
            <span className="text-xs text-text-dimmed">
              First connected <DateTime date={connection.firstConnectedAt} includeTime={false} />
            </span>
          ) : null}
        </span>
      </TableCell>
      <TableCell>
        {block === null
          ? "Allowed"
          : block.scope === "ORGANIZATION_CLIENT"
            ? "Blocked for everyone"
            : "Blocked"}
      </TableCell>
      <TableCell alignment="right" className="whitespace-nowrap">
        {block === null ? (
          <IntentButton
            label="Block"
            fields={{
              intent: "blockConnection",
              oauthClientId: connection.oauthClientId,
              userId: connection.userId,
            }}
            readOnly={readOnly}
          />
        ) : block.scope === "CONNECTION" ? (
          <IntentButton
            label="Unblock"
            fields={{ intent: "unblock", blockId: block.id }}
            readOnly={readOnly}
          />
        ) : null}
      </TableCell>
    </TableRow>
  );
}

// The connections list only has a next cursor, so going back means starting over.
function ForwardPagination({
  nextCursor,
  cursorParam,
}: {
  nextCursor?: string;
  cursorParam: string;
}) {
  const location = useLocation();
  const withCursor = (cursor: string | null) => {
    const params = new URLSearchParams(location.search);
    if (cursor) params.set(cursorParam, cursor);
    else params.delete(cursorParam);
    const search = params.toString();
    return search ? `${location.pathname}?${search}` : location.pathname;
  };
  const onLaterPage = new URLSearchParams(location.search).has(cursorParam);
  return (
    <div className="flex items-center gap-2">
      {onLaterPage ? (
        <LinkButton to={withCursor(null)} variant="tertiary/small">
          Back to first page
        </LinkButton>
      ) : null}
      {nextCursor ? (
        <LinkButton to={withCursor(nextCursor)} variant="secondary/small">
          Next
        </LinkButton>
      ) : null}
    </div>
  );
}

function IntentButton({
  label,
  fields,
  readOnly,
}: {
  label: string;
  fields: Record<string, string>;
  readOnly: boolean;
}) {
  const fetcher = useFetcher();
  return (
    <Button
      variant="tertiary/small"
      disabled={readOnly || fetcher.state !== "idle"}
      onClick={() => fetcher.submit(fields, { method: "post" })}
    >
      {label}
    </Button>
  );
}
