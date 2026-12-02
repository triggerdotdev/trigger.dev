// Session `.out` reads against a real S2 (s2-lite in a container): the turn refresh header that an
// agent writes on a turn-complete record is never returned, from a JSON read or from SSE.

import { createS2Container, type StartedS2Container } from "@internal/testcontainers/webapp";
import { AppendInput, AppendRecord, S2 } from "@s2-dev/streamstore";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { S2RealtimeStreams } from "~/services/realtime/s2realtimeStreams.server";

const TOKEN_HEADER = "public-access-token";
const DUMMY_TOKEN = "dummy-turn-credential-value";

describe("S2RealtimeStreams session .out credential headers", () => {
  let s2: StartedS2Container;
  let counter = 0;

  beforeAll(async () => {
    s2 = await createS2Container();
  }, 120_000);

  afterAll(async () => {
    await s2?.container.stop();
  });

  function createStreams() {
    return new S2RealtimeStreams({
      endpoint: `${s2.endpoint}/v1`,
      basin: s2.basin,
      accessToken: "unused",
      skipAccessTokens: true,
      logLevel: "error",
    });
  }

  const dataRecord = (text: string) =>
    AppendRecord.string({
      body: JSON.stringify({ data: { type: "text-delta", delta: text }, id: text }),
    });

  const turnComplete = (token?: string) =>
    AppendRecord.string({
      body: "",
      headers: [
        ["trigger-control", "turn-complete"],
        ...(token ? ([[TOKEN_HEADER, token]] as Array<[string, string]>) : []),
        ["session-in-event-id", "3"],
      ],
    });

  // What the oldest agent builds write: the token is a field of the record's body, no headers.
  const bodyTurnComplete = (token: string, id = "p-turn") =>
    AppendRecord.string({
      body: JSON.stringify({
        data: { type: "trigger:turn-complete", publicAccessToken: token },
        id,
      }),
    });

  /** Appends one batch per entry to a fresh session channel and returns the key. */
  async function seed(
    streams: S2RealtimeStreams,
    batches: AppendRecord[][],
    channel?: string,
    io: "out" | "in" = "out"
  ) {
    const key = `creds-${process.pid}-${counter++}`;
    const stream = new S2({
      accessToken: "unused",
      endpoints: { account: s2.endpoint, basin: s2.endpoint },
    })
      .basin(s2.basin)
      .stream(streams.toSessionStreamName(key, io, channel));
    for (const batch of batches) await stream.append(AppendInput.create(batch));
    return key;
  }

  function headerNames(records: Array<{ headers?: Array<[string, string]> }>) {
    return records.flatMap((r) => (r.headers ?? []).map(([name]) => name));
  }

  async function readSse(
    streams: S2RealtimeStreams,
    key: string,
    options?: object,
    channel?: string,
    io: "out" | "in" = "out"
  ) {
    const response = await streams.streamResponseFromSessionStream(
      new Request("http://localhost/realtime"),
      key,
      io,
      new AbortController().signal,
      { timeoutInSeconds: 1, ...options },
      channel
    );
    return { response, text: await response.text() };
  }

  // Catches: the turn refresh header coming back from a default `.out` read.
  it("omits the refresh header from JSON reads by default and keeps the other control headers", async () => {
    const streams = createStreams();
    const key = await seed(streams, [[dataRecord("a"), turnComplete(DUMMY_TOKEN)]]);

    const records = await streams.readSessionStreamRecords(key, "out");

    const names = headerNames(records);
    expect(names).not.toContain(TOKEN_HEADER);
    expect(names).toContain("trigger-control");
    expect(names).toContain("session-in-event-id");
    expect(JSON.stringify(records)).not.toContain(DUMMY_TOKEN);
  });

  // Catches: the SSE path serving S2's body unchanged, with the refresh header inside it.
  it("omits the refresh header from SSE reads by default and still delivers the turn-complete", async () => {
    const streams = createStreams();
    const key = await seed(streams, [[dataRecord("a"), turnComplete(DUMMY_TOKEN)]]);

    const { response, text } = await readSse(streams, key);

    expect(response.status).toBe(200);
    expect(text).not.toContain(TOKEN_HEADER);
    expect(text).not.toContain(DUMMY_TOKEN);
    expect(text).toContain('"trigger-control"');
    expect(text).toContain('"turn-complete"');
    expect(text).toContain('"session-in-event-id"');
    expect(response.headers.get("content-length")).toBeNull();
  });

  // Catches: a record written before the redaction existing in S2 (retained for days) being served.
  it("omits the header on records already in the stream, across several turns", async () => {
    const streams = createStreams();
    const key = await seed(streams, [
      [dataRecord("1"), turnComplete(`${DUMMY_TOKEN}-1`)],
      [dataRecord("2"), turnComplete(`${DUMMY_TOKEN}-2`)],
      [dataRecord("3"), turnComplete(`${DUMMY_TOKEN}-3`)],
    ]);

    const records = await streams.readSessionStreamRecords(key, "out");
    const { text } = await readSse(streams, key);

    expect(JSON.stringify(records)).not.toContain(DUMMY_TOKEN);
    expect(text).not.toContain(DUMMY_TOKEN);
    expect(records.filter((r) => r.headers?.some(([n]) => n === "trigger-control"))).toHaveLength(
      3
    );
  });

  // Catches: the default not applying on a named channel.
  it("omits the header on a named channel too", async () => {
    const streams = createStreams();
    const key = await seed(streams, [[turnComplete(DUMMY_TOKEN)]], "side");

    const records = await streams.readSessionStreamRecords(key, "out", undefined, "side");
    const { text } = await readSse(streams, key, undefined, "side");

    expect(JSON.stringify(records)).not.toContain(DUMMY_TOKEN);
    expect(text).not.toContain(DUMMY_TOKEN);
    expect(headerNames(records)).toContain("trigger-control");
  });

  // Catches: the settled shortcut (a reconnect after a finished turn) skipping the redaction.
  it("omits the header on the settled reconnect path", async () => {
    const streams = createStreams();
    const key = await seed(streams, [[dataRecord("a"), turnComplete(DUMMY_TOKEN)]]);

    const { response, text } = await readSse(streams, key, { peekSettled: true });

    expect(response.headers.get("X-Session-Settled")).toBe("true");
    expect(text).not.toContain(DUMMY_TOKEN);
    expect(text).toContain('"turn-complete"');
  });

  // Catches: the JSON read returning the token an older agent build wrote in the record body.
  it("omits the token from a turn-complete body on JSON reads and keeps the rest of the record", async () => {
    const streams = createStreams();
    const key = await seed(streams, [[dataRecord("a"), bodyTurnComplete(DUMMY_TOKEN, "p-tc")]]);

    const records = await streams.readSessionStreamRecords(key, "out");

    expect(JSON.stringify(records)).not.toContain(DUMMY_TOKEN);
    expect(records).toHaveLength(2);
    expect(records[0]!.data).toEqual({ type: "text-delta", delta: "a" });
    expect(records[1]!.data).toEqual({ type: "trigger:turn-complete" });
    expect(records[1]!.id).toBe("p-tc");
  });

  // Catches: the SSE read serving the body-form token, including on the settled reconnect path.
  it("omits the token from a turn-complete body on SSE reads", async () => {
    const streams = createStreams();
    const key = await seed(streams, [[dataRecord("a"), bodyTurnComplete(DUMMY_TOKEN, "p-tc")]]);

    for (const options of [undefined, { peekSettled: true }]) {
      const { response, text } = await readSse(streams, key, options);

      expect(response.status).toBe(200);
      expect(text).not.toContain(DUMMY_TOKEN);
      expect(text).not.toContain("publicAccessToken");
      expect(text).toContain("trigger:turn-complete");
      expect(text).toContain("p-tc");
      expect(text).toContain("text-delta");
    }
  });

  // Catches: text that only mentions the field name being changed by the filter.
  it("leaves a text record that mentions the token field unchanged", async () => {
    const streams = createStreams();
    const mention = "trigger:turn-complete publicAccessToken public-access-token";
    const key = await seed(streams, [[dataRecord(mention), turnComplete()]]);

    const records = await streams.readSessionStreamRecords(key, "out");
    const { text } = await readSse(streams, key);

    expect(records[0]!.data).toEqual({ type: "text-delta", delta: mention });
    expect(text).toContain(JSON.stringify(mention).slice(1, -1));
  });

  // Catches: the settled shortcut (an older body-form record, then a header-form turn-complete as
  // the tail) skipping the body-form removal. The legacy-only fixtures never settle: the tail
  // check needs the control header.
  it("omits an older body-form token on the settled reconnect path", async () => {
    const streams = createStreams();
    const key = await seed(streams, [
      [dataRecord("a"), bodyTurnComplete(`${DUMMY_TOKEN}-old`, "p-old")],
      [dataRecord("b"), turnComplete(DUMMY_TOKEN)],
    ]);

    const { response, text } = await readSse(streams, key, { peekSettled: true });

    expect(response.headers.get("X-Session-Settled")).toBe("true");
    expect(text).toContain("p-old");
    expect(text).toContain('"turn-complete"');
    expect(text).not.toContain(`${DUMMY_TOKEN}-old`);
    expect(text).not.toContain(DUMMY_TOKEN);
  });

  // Catches: the filter being applied to `.in`, where a server-side proxy may inject per-turn
  // credentials that the reader of `.in` needs to receive unchanged.
  describe.each([
    ["the default channel", undefined],
    ["a named channel", "side"],
  ])("%s on .in", (_name, channel) => {
    it("returns header-form and body-form records unchanged on JSON and SSE", async () => {
      const streams = createStreams();
      const key = await seed(
        streams,
        [[turnComplete(DUMMY_TOKEN), bodyTurnComplete(`${DUMMY_TOKEN}-body`, "p-in")]],
        channel,
        "in"
      );

      const records = await streams.readSessionStreamRecords(key, "in", undefined, channel);
      const { response, text } = await readSse(streams, key, undefined, channel, "in");

      expect(records[0]!.headers).toContainEqual([TOKEN_HEADER, DUMMY_TOKEN]);
      expect(records[1]!.data).toEqual({
        type: "trigger:turn-complete",
        publicAccessToken: `${DUMMY_TOKEN}-body`,
      });
      expect(response.status).toBe(200);
      expect(text).toContain(JSON.stringify([TOKEN_HEADER, DUMMY_TOKEN]));
      expect(text).toContain(`${DUMMY_TOKEN}-body`);
      expect(text).toContain("publicAccessToken");
    });
  });

  // Catches: the removal living in only one branch of the read, so a resumed or tail-start
  // subscription gets the record unfiltered.
  describe.each([
    ["header", (token: string) => turnComplete(token)],
    ["body", (token: string) => bodyTurnComplete(token)],
  ])("%s form", (_form, makeTurnComplete) => {
    it("is omitted when the read resumes from a Last-Event-ID", async () => {
      const streams = createStreams();
      const key = await seed(streams, [[dataRecord("a"), makeTurnComplete(DUMMY_TOKEN)]]);

      const { text } = await readSse(streams, key, { lastEventId: "0" });

      expect(text).toContain("turn-complete");
      expect(text).not.toContain(DUMMY_TOKEN);
    });

    it("is omitted when the read starts from the latest record", async () => {
      const streams = createStreams();
      const key = await seed(streams, [[dataRecord("a"), makeTurnComplete(DUMMY_TOKEN)]]);

      const { text } = await readSse(streams, key, { startFrom: "latest" });

      expect(text).toContain("turn-complete");
      expect(text).not.toContain(DUMMY_TOKEN);
    });
  });
});
