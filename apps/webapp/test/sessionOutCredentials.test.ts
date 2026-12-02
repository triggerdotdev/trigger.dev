import { describe, expect, it } from "vitest";
import {
  redactCredentialHeaders,
  redactSessionSseBody,
  redactTurnCompleteData,
} from "~/services/realtime/sessionOutCredentials.server";

const TOKEN_HEADER = "public-access-token";
const DUMMY_TOKEN = "dummy-turn-credential-value";

describe("redactCredentialHeaders", () => {
  // Catches: a record still carrying the refresh header after the filter.
  it("drops only the refresh header and keeps the order of the others", () => {
    const headers: Array<[string, string]> = [
      ["trigger-control", "turn-complete"],
      [TOKEN_HEADER, DUMMY_TOKEN],
      ["session-in-event-id", "7"],
    ];

    expect(redactCredentialHeaders(headers)).toEqual([
      ["trigger-control", "turn-complete"],
      ["session-in-event-id", "7"],
    ]);
  });

  it("matches the header name regardless of case", () => {
    expect(redactCredentialHeaders([["Public-Access-Token", DUMMY_TOKEN]])).toEqual([]);
  });

  it("passes through records without headers", () => {
    expect(redactCredentialHeaders(undefined)).toBeUndefined();
    expect(redactCredentialHeaders([])).toEqual([]);
  });
});

// The framing s2-lite 0.40.0 returns for a session `.out` read (raw header names).
const dataEvent =
  'event: batch\nid: 0,1,60\ndata: {"records":[{"seq_num":0,"timestamp":1,"body":"{\\"data\\":{\\"type\\":\\"text-delta\\",\\"delta\\":\\"hi\\"},\\"id\\":\\"p0\\"}"}]}\n\n';
const turnCompleteEvent = `event: batch\nid: 1,2,168\ndata: {"records":[{"seq_num":1,"timestamp":2,"headers":[["trigger-control","turn-complete"],["${TOKEN_HEADER}","${DUMMY_TOKEN}"],["session-in-event-id","0"]]}]}\n\n`;
const turnCompleteRedacted = `event: batch\nid: 1,2,168\ndata: {"records":[{"seq_num":1,"timestamp":2,"headers":[["trigger-control","turn-complete"],["session-in-event-id","0"]]}]}\n\n`;
const pingEvent = 'event: ping\ndata: {"timestamp":3,"tail":{"seq_num":2,"timestamp":2}}\n\n';
const doneEvent = "data: [DONE]\n\n";

async function runThrough(chunks: string[]): Promise<string> {
  const encoder = new TextEncoder();
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  const out = await new Response(source.pipeThrough(redactSessionSseBody())).text();
  return out;
}

/** Every way to cut `text` into two byte-level pieces, so events split mid-token and mid-codepoint. */
function splitsOf(bytes: Uint8Array): Uint8Array[][] {
  const splits: Uint8Array[][] = [];
  for (let i = 0; i <= bytes.length; i++) splits.push([bytes.slice(0, i), bytes.slice(i)]);
  return splits;
}

async function runThroughBytes(pieces: Uint8Array[]): Promise<string> {
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const piece of pieces) controller.enqueue(piece);
      controller.close();
    },
  });
  return new Response(source.pipeThrough(redactSessionSseBody())).text();
}

describe("redactSessionSseBody", () => {
  // Catches: the refresh header surviving the SSE path, which the JSON-drain filter alone would
  // not cover.
  it("removes the refresh header from a batch event and leaves the rest of the event intact", async () => {
    const out = await runThrough([dataEvent + turnCompleteEvent + pingEvent + doneEvent]);

    expect(out).toBe(dataEvent + turnCompleteRedacted + pingEvent + doneEvent);
    expect(out).not.toContain(TOKEN_HEADER);
    expect(out).not.toContain(DUMMY_TOKEN);
  });

  // Catches: the filter changing events that never carried the header (reserialized JSON, a
  // dropped `id:` line, rewritten whitespace), which would break clients' cursors.
  it("passes events without the header through byte for byte", async () => {
    const withUnicode =
      'event: batch\nid: 4,1,80\ndata: {"records":[{"seq_num":4,"timestamp":5,"body":"{\\"data\\":\\"h\\u00e9llo \u{1f600}\\"}"}]}\n\n';
    const controlWithoutToken =
      'event: batch\nid: 5,1,90\ndata: {"records":[{"seq_num":5,"timestamp":6,"headers":[["trigger-control","turn-complete"],["session-in-event-id","1"]],"extra":1.0}]}\n\n';
    const input = dataEvent + withUnicode + controlWithoutToken + pingEvent + doneEvent;

    expect(await runThrough([input])).toBe(input);
  });

  // Catches: an event split across network chunks slipping past the filter, or the filter
  // corrupting a multi-byte character split across two chunks.
  it("gives the same output at every byte offset a chunk boundary can fall on", async () => {
    const input = dataEvent + turnCompleteEvent + pingEvent + doneEvent;
    const expected = dataEvent + turnCompleteRedacted + pingEvent + doneEvent;
    const bytes = new TextEncoder().encode(input);

    for (const [a, b] of splitsOf(bytes)) {
      expect(await runThroughBytes([a, b])).toBe(expected);
    }

    const unicodeInput =
      'event: batch\nid: 4,1,80\ndata: {"records":[{"seq_num":4,"timestamp":5,"body":"héllo \u{1f600}"}]}\n\n' +
      turnCompleteEvent;
    const unicodeExpected =
      'event: batch\nid: 4,1,80\ndata: {"records":[{"seq_num":4,"timestamp":5,"body":"héllo \u{1f600}"}]}\n\n' +
      turnCompleteRedacted;
    for (const [a, b] of splitsOf(new TextEncoder().encode(unicodeInput))) {
      expect(await runThroughBytes([a, b])).toBe(unicodeExpected);
    }
  });

  it("handles CRLF event terminators", async () => {
    const crlf = turnCompleteEvent.replaceAll("\n", "\r\n");
    const out = await runThrough([crlf]);

    expect(out).not.toContain(DUMMY_TOKEN);
    expect(out).toContain("trigger-control");
  });

  // Catches: a cut-off upstream flushing the unfinished event with the header intact.
  it("drops a trailing partial event that carries the header instead of emitting it", async () => {
    const partial = turnCompleteEvent.slice(0, turnCompleteEvent.length - 2);
    const out = await runThrough([dataEvent + partial]);

    expect(out).toBe(dataEvent);
    expect(out).not.toContain(DUMMY_TOKEN);
  });

  it("emits a trailing partial event that has no header", async () => {
    const partial = "event: ping\ndata: {";
    expect(await runThrough([dataEvent + partial])).toBe(dataEvent + partial);
  });

  // Catches: a batch carrying the header on one record and not another losing the sibling record.
  it("keeps sibling records of a batch when it filters one record's headers", async () => {
    const batch = `event: batch\nid: 1,2,200\ndata: {"records":[{"seq_num":1,"timestamp":2,"body":"{\\"data\\":1,\\"id\\":\\"a\\"}"},{"seq_num":2,"timestamp":2,"headers":[["trigger-control","turn-complete"],["${TOKEN_HEADER}","${DUMMY_TOKEN}"]]}]}\n\n`;
    const out = await runThrough([batch]);

    expect(out).not.toContain(DUMMY_TOKEN);
    const data = JSON.parse(out.split("\ndata: ")[1]!.trim());
    expect(data.records).toHaveLength(2);
    expect(data.records[0].body).toBe('{"data":1,"id":"a"}');
    expect(data.records[1].headers).toEqual([["trigger-control", "turn-complete"]]);
  });

  // Catches: a data record whose body merely mentions the header name being rewritten or dropped.
  it("does not touch a data record whose payload mentions the header name", async () => {
    const mention = `event: batch\nid: 9,1,100\ndata: {"records":[{"seq_num":9,"timestamp":2,"body":"{\\"data\\":\\"the ${TOKEN_HEADER} header\\",\\"id\\":\\"p9\\"}"}]}\n\n`;

    expect(await runThrough([mention])).toBe(mention);
  });
});

// Older turn-complete records carry the refresh token in the record body instead of a header.
const bodyRecord = (seq: number, data: unknown, id = `p${seq}`) => ({
  seq_num: seq,
  timestamp: seq + 1,
  body: JSON.stringify({ data, id }),
});
const batchEvent = (records: unknown[], id = "2,3,200") =>
  `event: batch\nid: ${id}\ndata: ${JSON.stringify({ records })}\n\n`;
const turnCompleteBody = { type: "trigger:turn-complete", publicAccessToken: DUMMY_TOKEN };
const turnCompleteBodyRedacted = { type: "trigger:turn-complete" };

describe("redactTurnCompleteData", () => {
  // Catches: the JSON read returning the refresh token carried in a record's data.
  it("removes the token from a turn-complete data object and keeps its other fields", () => {
    expect(
      redactTurnCompleteData({ type: "trigger:turn-complete", publicAccessToken: "x", extra: 1 })
    ).toEqual({ type: "trigger:turn-complete", extra: 1 });
  });

  it("returns every other value as the same reference", () => {
    const text = { type: "text-delta", publicAccessToken: "mentioned" };
    const noToken = { type: "trigger:turn-complete" };
    expect(redactTurnCompleteData(text)).toBe(text);
    expect(redactTurnCompleteData(noToken)).toBe(noToken);
    expect(redactTurnCompleteData("trigger:turn-complete publicAccessToken")).toBe(
      "trigger:turn-complete publicAccessToken"
    );
    expect(redactTurnCompleteData(null)).toBeNull();
    expect(redactTurnCompleteData(undefined)).toBeUndefined();
  });
});

describe("redactSessionSseBody: token in the record body", () => {
  const legacy = batchEvent([
    bodyRecord(1, { type: "text-delta", delta: "hi" }),
    bodyRecord(2, turnCompleteBody, "p2"),
  ]);
  const legacyRedacted = batchEvent([
    bodyRecord(1, { type: "text-delta", delta: "hi" }),
    bodyRecord(2, turnCompleteBodyRedacted, "p2"),
  ]);

  // Catches: the SSE path returning a token that an older agent wrote in the turn-complete body.
  it("removes the token from a turn-complete body and keeps the rest of the record and batch", async () => {
    const out = await runThrough([dataEvent + legacy + pingEvent + doneEvent]);

    expect(out).toBe(dataEvent + legacyRedacted + pingEvent + doneEvent);
    expect(out).not.toContain(DUMMY_TOKEN);
    expect(out).not.toContain("publicAccessToken");
  });

  // Catches: an event split across chunks slipping past the body check.
  it("gives the same output at every byte offset a chunk boundary can fall on", async () => {
    const input = dataEvent + legacy + doneEvent;
    for (const [a, b] of splitsOf(new TextEncoder().encode(input))) {
      expect(await runThroughBytes([a, b])).toBe(dataEvent + legacyRedacted + doneEvent);
    }
  });

  // Catches: a text chunk that merely talks about the token field being rewritten or dropped.
  it("passes records that only mention the words byte for byte", async () => {
    const mention = batchEvent([
      bodyRecord(1, { type: "text-delta", delta: "set trigger:turn-complete publicAccessToken" }),
      bodyRecord(2, { type: "trigger:turn-complete", note: "publicAccessToken" }),
      bodyRecord(3, { type: "text-delta", publicAccessToken: "kept" }),
    ]);

    expect(await runThrough([mention])).toBe(mention);
  });

  // Catches: a body the filter can't read being passed along when it may hold the token.
  it("drops an event whose body mentions both markers but is not JSON", async () => {
    const unreadable = `event: batch\nid: 1,1,90\ndata: ${JSON.stringify({
      records: [
        {
          seq_num: 1,
          timestamp: 2,
          body: `{"data":{"type":"trigger:turn-complete","publicAccessToken":"${DUMMY_TOKEN}`,
        },
      ],
    })}\n\n`;

    expect(await runThrough([dataEvent + unreadable + doneEvent])).toBe(dataEvent + doneEvent);
  });

  // Catches: a cut-off upstream flushing an unfinished body-form event.
  it("drops a trailing partial event that carries the body form", async () => {
    const partial = legacy.slice(0, legacy.length - 2);

    expect(await runThrough([dataEvent + partial])).toBe(dataEvent);
  });
});

describe("redactSessionSseBody: which events are parsed", () => {
  // Catches: the pre-check depending on S2 leaving `headers` out of records that have none; an
  // event with neither marker must not be parsed, so it is emitted even when it is not JSON.
  it("does not parse an event that has neither marker, whatever its headers key looks like", async () => {
    const notJson = 'event: batch\nid: 3,1,60\ndata: {not json, "headers":[]\n\n';

    expect(await runThrough([notJson])).toBe(notJson);
  });

  it("passes a batch with an empty headers list on every record through byte for byte", async () => {
    const empty = `event: batch\nid: 3,2,120\ndata: {"records":[{"seq_num":3,"timestamp":4,"headers":[],"body":"{\\"data\\":{\\"type\\":\\"text-delta\\",\\"delta\\":\\"a\\"},\\"id\\":\\"p3\\"}"},{"seq_num":4,"timestamp":4,"headers":[],"body":"{\\"data\\":1,\\"id\\":\\"p4\\"}"}]}\n\n`;

    expect(await runThrough([empty + doneEvent])).toBe(empty + doneEvent);
  });

  // Catches: the header check being case-sensitive now that the gate is a text match.
  it("still removes the header when its name is in another case", async () => {
    const upper = turnCompleteEvent.replace(TOKEN_HEADER, "Public-Access-Token");

    const out = await runThrough([upper]);

    expect(out).not.toContain(DUMMY_TOKEN);
    expect(out).toContain("trigger-control");
  });

  // Catches: an unreadable event that holds the header being passed along.
  it("drops an unreadable event that holds the header name", async () => {
    const broken = `event: batch\nid: 1,1,90\ndata: {"records":[{"headers":[["${TOKEN_HEADER}","${DUMMY_TOKEN}"]\n\n`;

    expect(await runThrough([broken])).toBe("");
  });
});

// The same names spelled with JSON `\uXXXX` escapes decode to the same record, so the filter has to
// decide on the decoded record, not on how the text happens to be spelled.
describe("redactSessionSseBody: escaped spellings", () => {
  const rawBatch = (record: Record<string, unknown>) =>
    `event: batch\nid: 4,1,150\ndata: ${JSON.stringify({ records: [record] })}\n\n`;
  const envelopeText = (data: string) => `{"data":${data},"id":"p4"}`;
  const tokenValue = `"${DUMMY_TOKEN}"`;

  // Catches: an SSE record whose header name is written with escapes skipping the text gate.
  it("removes a header whose name is spelled with escapes, in any case", async () => {
    for (const name of ["public\\u002daccess-token", "\\u0050ublic-Access-Token"]) {
      const event = `event: batch\nid: 1,2,168\ndata: {"records":[{"seq_num":1,"timestamp":2,"headers":[["trigger-control","turn-complete"],["${name}","${DUMMY_TOKEN}"]]}]}\n\n`;

      const out = await runThrough([event]);

      expect(out).not.toContain(DUMMY_TOKEN);
      expect(out).toContain("trigger-control");
    }
  });

  // Catches: a turn-complete body whose field name or type is spelled with escapes keeping its token.
  it.each([
    ["field name", `{"type":"trigger:turn-complete","\\u0070ublicAccessToken":${tokenValue}}`],
    ["type value", `{"type":"trigger\\u003aturn-complete","publicAccessToken":${tokenValue}}`],
    ["type key", `{"\\u0074ype":"trigger:turn-complete","publicAccessToken":${tokenValue}}`],
    [
      "type value and field name",
      `{"type":"\\u0074rigger:turn-complete","\\u0070ublicAccessToken":${tokenValue}}`,
    ],
  ])("removes the token from a body with an escaped %s", async (_what, data) => {
    const event = rawBatch({ seq_num: 4, timestamp: 5, body: envelopeText(data) });

    const out = await runThrough([event]);

    expect(out).not.toContain(DUMMY_TOKEN);
    expect(out).toContain("p4");
    const record = JSON.parse(out.split("data: ")[1]!.split("\n")[0]!).records[0];
    expect(JSON.parse(record.body).data).toEqual({ type: "trigger:turn-complete" });
  });

  // Catches: the escape rule dropping or rewriting records that only carry a literal backslash-u.
  it("passes a text delta that holds a literal backslash-u byte for byte", async () => {
    const event = batchEvent([
      bodyRecord(1, { type: "text-delta", delta: "write \\u0041 for A, or \\u00e9" }),
      { seq_num: 2, timestamp: 3, body: "not json \\u0041" },
    ]);

    expect(await runThrough([event])).toBe(event);
  });
});
