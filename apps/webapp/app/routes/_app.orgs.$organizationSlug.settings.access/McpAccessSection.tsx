import { useFetcher, useLocation } from "@remix-run/react";
import type { ReactNode } from "react";
import { InlineCode } from "~/components/code/InlineCode";
import { McpClientName } from "~/components/mcp/McpClientName";
import { Button, LinkButton } from "~/components/primitives/Buttons";
import { DateTime } from "~/components/primitives/DateTime";
import { Paragraph } from "~/components/primitives/Paragraph";
import { InformationCircleIcon } from "@heroicons/react/20/solid";
import { Header3 } from "~/components/primitives/Headers";
import { SimpleTooltip } from "~/components/primitives/Tooltip";
import { SettingsRow, SettingsRowDescription } from "~/components/primitives/SettingsLayout";
import { Switch } from "~/components/primitives/Switch";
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
          description="MCP clients that members of this organization have connected. Blocking a connection is not a hard stop: a client that registers again gets a new identity."
          action={<ForwardPagination nextCursor={nextCursor} cursorParam={cursorParam} />}
        />
        <Table>
          <TableHeader>
            <TableRow>
              <TableHeaderCell>Member</TableHeaderCell>
              <TableHeaderCell>Client</TableHeaderCell>
              <TableHeaderCell>First connected</TableHeaderCell>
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
              <TableBlankRow colSpan={5}>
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
    <div className="flex w-full items-end justify-between gap-8 pb-2 pt-8">
      <div className="space-y-0.5">
        <div className="flex items-center gap-1.5">
          <Header3>{title}</Header3>
          {info && (
            <SimpleTooltip
              tabbable
              asChild
              button={
                <button type="button" aria-label={info} className="h-fit">
                  <InformationCircleIcon className="size-3.5 text-text-dimmed" />
                </button>
              }
              content={info}
            />
          )}
        </div>
        {description ? <SettingsRowDescription>{description}</SettingsRowDescription> : null}
      </div>
      {action ? <div className="flex flex-none items-center">{action}</div> : null}
    </div>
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
      title={ALLOW_MCP_TITLE}
      description={
        <>
          When off, every call to the remote MCP server in this organization is refused. The local{" "}
          <InlineCode variant="extra-small">trigger mcp</InlineCode> server uses the API with a
          personal access token and is not affected.
        </>
      }
      action={
        <Switch
          variant="medium"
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
        <McpClientName
          client={{
            displayName: connection.clientDisplayName,
            selfReportedName: connection.clientSelfReportedName,
          }}
        />
      </TableCell>
      <TableCell>
        {connection.firstConnectedAt ? <DateTime date={connection.firstConnectedAt} /> : "–"}
      </TableCell>
      <TableCell>
        {block === null
          ? "Allowed"
          : block.scope === "ORGANIZATION_CLIENT"
            ? "Blocked for everyone"
            : "Blocked"}
      </TableCell>
      <TableCell alignment="right">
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
