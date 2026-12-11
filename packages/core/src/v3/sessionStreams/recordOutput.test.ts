import { describe, expect, it } from "vitest";
import {
  decodeSessionRecordOutput,
  encodeSessionRecordOutput,
  rawSessionOutput,
  SESSION_RECORD_OUTPUT_TYPE,
} from "./recordOutput.js";

describe("session record output", () => {
  // Catches: a body or id changed on the way through (trimmed, re-escaped, or cut at a newline
  // inside the body or the id), so the waiter reads a different message, or the same message under
  // a different id than the stream gives it.
  it.each([
    ["a JSON body", { seqNum: 0, id: "abc1234" }, '{"kind":"message","text":"hi \\"there\\""}'],
    ["a body containing newlines", { seqNum: 41, id: "p1" }, "line one\nline two\n\nline four\n"],
    ["an empty body", { seqNum: 7, id: "p1" }, ""],
    ["an id with special characters", { seqNum: 3, id: 'a"b\\c\nd:é 🙂' }, "body"],
    ["the largest safe seq", { seqNum: Number.MAX_SAFE_INTEGER, id: "p1" }, "x"],
  ])("round-trips %s byte for byte", (_case, record, body) => {
    const value = encodeSessionRecordOutput(record, body);

    expect(value.endsWith(`\n${body}`)).toBe(true);
    expect(decodeSessionRecordOutput(value, SESSION_RECORD_OUTPUT_TYPE)).toEqual({
      ...record,
      body,
    });
  });

  // Catches: a raw, offloaded or malformed output read as a hand-over, which would deliver the
  // wrong message or skip the re-read that finds the real one.
  it.each([
    ["a raw output", '{"seqNum":3,"id":"p"}\nhello', "application/json"],
    ["an offloaded output", '{"seqNum":3,"id":"p"}\nhello', "application/store"],
    ["no type", '{"seqNum":3,"id":"p"}\nhello', undefined],
    ["no newline", '{"seqNum":3,"id":"p"}', SESSION_RECORD_OUTPUT_TYPE],
    ["a header that is not JSON", "3\nhello", SESSION_RECORD_OUTPUT_TYPE],
    ["a header that is not an object", "[3]\nhello", SESSION_RECORD_OUTPUT_TYPE],
    ["a missing id", '{"seqNum":3}\nhello', SESSION_RECORD_OUTPUT_TYPE],
    ["an empty id", '{"seqNum":3,"id":""}\nhello', SESSION_RECORD_OUTPUT_TYPE],
    ["a non-string id", '{"seqNum":3,"id":3}\nhello', SESSION_RECORD_OUTPUT_TYPE],
    ["a missing seq", '{"id":"p"}\nhello', SESSION_RECORD_OUTPUT_TYPE],
    ["a non-integer seq", '{"seqNum":3.5,"id":"p"}\nhello', SESSION_RECORD_OUTPUT_TYPE],
    ["a seq given as a string", '{"seqNum":"3","id":"p"}\nhello', SESSION_RECORD_OUTPUT_TYPE],
    ["a negative seq", '{"seqNum":-1,"id":"p"}\nhello', SESSION_RECORD_OUTPUT_TYPE],
    [
      "a seq past the safe range",
      '{"seqNum":9007199254740993,"id":"p"}\nhello',
      SESSION_RECORD_OUTPUT_TYPE,
    ],
    ["a non-string value", 3, SESSION_RECORD_OUTPUT_TYPE],
    ["an object value", { seqNum: 3, id: "p", body: "hello" }, SESSION_RECORD_OUTPUT_TYPE],
  ])("does not decode %s", (_case, value, type) => {
    expect(decodeSessionRecordOutput(value, type)).toBeUndefined();
  });
});

describe("a session waitpoint's output as users see it", () => {
  // Catches: the dashboard, the API or MCP showing an opted-in waiter's header line or record type,
  // where a waiter without the opt-in shows the message body typed as JSON.
  it("shows a record output as the raw output a waiter without the opt-in gets", () => {
    const body = '{"kind":"message","text":"line one\\nline two"}';
    const record = encodeSessionRecordOutput({ seqNum: 4, id: "p1" }, body);

    expect(rawSessionOutput(record, SESSION_RECORD_OUTPUT_TYPE)).toEqual(
      rawSessionOutput(body, "application/json")
    );
    expect(rawSessionOutput(record, SESSION_RECORD_OUTPUT_TYPE)).toEqual({
      output: body,
      outputType: "application/json",
    });
  });

  // Catches: any other output rewritten, including one that only looks like a record (a raw body
  // starting with a header line, or a record type over a malformed value) and an offloaded output.
  it.each([
    ["a raw output that looks like a record", '{"seqNum":3,"id":"p"}\nhello', "application/json"],
    ["an offloaded output", "waitpoint_abc/token.txt", "application/store"],
    ["a malformed record", "no header", SESSION_RECORD_OUTPUT_TYPE],
    ["no output", null, null],
    ["an output without a type", "hello", undefined],
  ])("leaves %s as stored", (_case, output, outputType) => {
    expect(rawSessionOutput(output, outputType)).toEqual({ output, outputType });
  });
});
