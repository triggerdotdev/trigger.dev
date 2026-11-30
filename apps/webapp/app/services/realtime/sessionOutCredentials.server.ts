import { PUBLIC_ACCESS_TOKEN_HEADER } from "@trigger.dev/core/v3";

/**
 * A `turn-complete` record on the session `.out` stream written by an older agent can carry a turn
 * refresh token, as a header or, for the oldest builds, as a field of the record's body. No reader
 * receives it: `S2RealtimeStreams` drops it from every session `.out` read, from the JSON read and
 * from the SSE stream alike, so a new reader is covered without opting in.
 */

/** A record can't hold more than S2's batch limit; a longer event means the stream isn't S2's. */
const MAX_BUFFERED_EVENT_CHARS = 8 * 1024 * 1024;

/** The refresh header is the only name dropped, compared case-insensitively. */
const isCredentialHeader = (name: string) => name.toLowerCase() === PUBLIC_ACCESS_TOKEN_HEADER;

export function redactCredentialHeaders<T extends [string, string]>(
  headers: T[] | undefined
): T[] | undefined {
  if (!headers) return headers;
  return headers.some(([name]) => isCredentialHeader(name))
    ? headers.filter(([name]) => !isCredentialHeader(name))
    : headers;
}

const TURN_COMPLETE_TYPE = "trigger:turn-complete";
const TURN_TOKEN_FIELD = "publicAccessToken";

/**
 * What an event or a body has to contain before it is parsed: the header name (any case), the
 * body field, or a `\u` escape. JSON can spell any of these ASCII names with escapes, and every
 * such spelling contains a `\u`, so the text check never has to know the spellings: whatever it
 * lets through unparsed holds no escape and no marker. It reads the text only, so it doesn't
 * depend on how S2 serializes a record's `headers` when it has none.
 */
const MARKER = new RegExp(`${PUBLIC_ACCESS_TOKEN_HEADER}|${TURN_TOKEN_FIELD}|\\\\u`, "i");

/**
 * Removes the token field from a turn-complete record's data (the parsed `data` of a body-form
 * record). Any other value comes back as the same reference.
 */
export function redactTurnCompleteData<T>(data: T): T {
  if (typeof data !== "object" || data === null) return data;
  const fields = data as Record<string, unknown>;
  if (fields.type !== TURN_COMPLETE_TYPE || !(TURN_TOKEN_FIELD in fields)) return data;
  const { [TURN_TOKEN_FIELD]: _removed, ...rest } = fields;
  return rest as T;
}

/**
 * Rewrites a record body that holds a turn-complete token. The same string comes back when it
 * doesn't, and `null` when the body mentions both markers but can't be read as JSON.
 * A body is parsed when it names both markers or holds an escape, then judged on the decoded record.
 */
function redactRecordBody(body: string): string | null {
  const spelledOut = body.includes(TURN_COMPLETE_TYPE) && body.includes(TURN_TOKEN_FIELD);
  if (!spelledOut && !body.includes("\\u")) return body;
  let envelope: { data?: unknown } | null;
  try {
    envelope = JSON.parse(body) as typeof envelope;
  } catch {
    // Text that isn't JSON has no field to read a token from, unless it names both markers.
    return spelledOut ? null : body;
  }
  const data = redactTurnCompleteData(envelope?.data);
  return data === envelope?.data ? body : JSON.stringify({ ...envelope, data });
}

const EVENT_TERMINATOR = /\r?\n\r?\n/;

/**
 * Rewrites one SSE event. An event is only parsed when its text holds a marker, and it is returned
 * untouched unless a token was actually removed. `undefined` drops the event.
 */
function redactEvent(event: string): string | undefined {
  if (!MARKER.test(event)) return event;

  let changed = false;
  const lines = event.split(/\r?\n/);
  const eol = event.includes("\r\n") ? "\r\n" : "\n";
  const out: string[] = [];
  for (const line of lines) {
    if (!line.startsWith("data:") || !MARKER.test(line)) {
      out.push(line);
      continue;
    }
    const prefix = line.startsWith("data: ") ? "data: " : "data:";
    let parsed: {
      records?: Array<{ headers?: Array<[string, string]>; body?: unknown }>;
    };
    try {
      parsed = JSON.parse(line.slice(prefix.length)) as typeof parsed;
    } catch {
      // Can't prove the line is clean: drop the event rather than pass it along.
      return undefined;
    }
    let lineChanged = false;
    for (const record of parsed.records ?? []) {
      const redacted = redactCredentialHeaders(record.headers);
      if (redacted !== record.headers) {
        record.headers = redacted;
        lineChanged = true;
      }
      if (typeof record.body === "string") {
        const body = redactRecordBody(record.body);
        // Unreadable body that carries both markers: drop the whole event, every record in
        // this batch with it, on purpose. Neither the SDK nor the webapp writes such a body.
        if (body === null) return undefined;
        if (body !== record.body) {
          record.body = body;
          lineChanged = true;
        }
      }
    }
    changed ||= lineChanged;
    out.push(lineChanged ? `${prefix}${JSON.stringify(parsed)}` : line);
  }
  return changed ? out.join(eol) : event;
}

/**
 * A `TransformStream` over S2's SSE body that removes the token from each event. It
 * buffers up to the next blank line, so it adds no latency beyond one event. Events that carry no
 * token are re-emitted byte for byte, and a cut-off trailing event that might carry
 * one is dropped instead of flushed.
 */
export function redactSessionSseBody(): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  let scanFrom = 0;

  const emit = (controller: TransformStreamDefaultController<Uint8Array>, text: string) => {
    if (text) controller.enqueue(encoder.encode(text));
  };

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });

      for (;;) {
        // Resume just before the previous end so a terminator split across chunks is found.
        const from = Math.max(0, scanFrom - 3);
        const match = EVENT_TERMINATOR.exec(buffer.slice(from));
        if (!match) break;
        const end = from + match.index + match[0].length;
        const eventBody = buffer.slice(0, from + match.index);
        const terminator = match[0];
        buffer = buffer.slice(end);
        scanFrom = 0;
        const redacted = redactEvent(eventBody);
        if (redacted !== undefined) emit(controller, redacted + terminator);
      }
      scanFrom = buffer.length;

      if (buffer.length > MAX_BUFFERED_EVENT_CHARS) {
        controller.error(new Error("Session stream event exceeds the buffer limit"));
      }
    },
    flush(controller) {
      buffer += decoder.decode();
      // An unfinished event is emitted only when it can't carry a token.
      if (buffer && !MARKER.test(buffer)) emit(controller, buffer);
      buffer = "";
    },
  });
}
