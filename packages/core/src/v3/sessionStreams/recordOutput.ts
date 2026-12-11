/**
 * The waitpoint output a session `.in` waiter receives when it opts in with `outputFormat: "record"`
 * on its wait request: a JSON header line with the waking record's S2 sequence number and its part
 * id (the id a tail read gives the same record), then the record body exactly as appended. The body
 * follows the header unescaped, so it is never re-encoded; JSON escapes any newline in the id, so
 * the first newline always ends the header. Waiters that don't opt in keep the raw body as output.
 *
 * The record a waiter receives is the one whose append completed its waitpoint, not the one after
 * the waiter's cursor. It can be ahead of that cursor (an earlier append's drain was delayed, so a
 * later one woke the waiter: a gap), or at or below it (a delayed drain of a record already read).
 * A consumer treats it as delivered only when its seqNum is the next one after its own cursor, and
 * otherwise reads the channel from its cursor as it would without the opt-in.
 */
export const SESSION_RECORD_OUTPUT_TYPE = "application/vnd.trigger.session-record";

export type SessionRecordRef = { seqNum: number; id: string };

export function encodeSessionRecordOutput(record: SessionRecordRef, body: string): string {
  return `${JSON.stringify({ seqNum: record.seqNum, id: record.id })}\n${body}`;
}

/** Returns undefined for any output that is not a well-formed record output, so the caller re-reads. */
export function decodeSessionRecordOutput(
  value: unknown,
  type: string | undefined
): (SessionRecordRef & { body: string }) | undefined {
  if (type !== SESSION_RECORD_OUTPUT_TYPE || typeof value !== "string") return undefined;

  const newline = value.indexOf("\n");
  if (newline === -1) return undefined;

  const header = parseHeader(value.slice(0, newline));
  if (!header) return undefined;

  return { ...header, body: value.slice(newline + 1) };
}

/**
 * A waitpoint's output as users see it (the dashboard, the API, MCP): a record output shows as the
 * raw output a waiter without the opt-in gets, its body typed as JSON, so the opt-in never changes
 * what anyone reads. Any other output passes through. Only the run resuming from the waitpoint
 * reads the record itself.
 */
export function rawSessionOutput<Output, OutputType extends string | null | undefined>(
  output: Output,
  outputType: OutputType
): { output: Output | string; outputType: OutputType | "application/json" } {
  const record = decodeSessionRecordOutput(output, outputType ?? undefined);
  if (!record) return { output, outputType };
  return { output: record.body, outputType: "application/json" };
}

function parseHeader(line: string): SessionRecordRef | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;

  const { seqNum, id } = parsed as Record<string, unknown>;
  if (typeof seqNum !== "number" || !Number.isSafeInteger(seqNum) || seqNum < 0) return undefined;
  if (typeof id !== "string" || id.length === 0) return undefined;

  return { seqNum, id };
}
