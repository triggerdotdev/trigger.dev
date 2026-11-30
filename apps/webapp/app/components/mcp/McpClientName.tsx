import { mcpClientName } from "~/utils/mcpClient";

/** A self-reported name is chosen by the client: plain text, clipped, and marked as such. */
export function McpClientName({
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
      {selfReported ? <span className="text-text-dimmed">(self-reported)</span> : null}
    </span>
  );
}
