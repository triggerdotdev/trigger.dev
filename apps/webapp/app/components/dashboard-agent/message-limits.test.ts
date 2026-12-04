import { describe, expect, it } from "vitest";
import {
  checkMessageParts,
  declaredBodyBytes,
  exceedsMessageBodyBytes,
  hasOnlyTextParts,
  MAX_MESSAGE_BODY_BYTES,
  MAX_MESSAGE_CHARS,
  MAX_MESSAGE_PARTS,
  MESSAGE_ANNOUNCE_STEP,
  MESSAGE_CHARS_WARN_AT,
  MESSAGE_LIMIT_REACHED_ANNOUNCEMENT,
  messageCountAnnouncement,
} from "./message-limits";

describe("message limits", () => {
  it("lets a long real question through", () => {
    const text = "why did this fail?\n".repeat(50);

    expect(exceedsMessageBodyBytes(Buffer.byteLength(text, "utf8"))).toBe(false);
    expect(checkMessageParts([{ type: "text", text }])).toBeNull();
  });

  it("refuses a pasted dump by bytes", () => {
    expect(exceedsMessageBodyBytes(MAX_MESSAGE_BODY_BYTES)).toBe(false);
    expect(exceedsMessageBodyBytes(MAX_MESSAGE_BODY_BYTES + 1)).toBe(true);
  });

  it("counts multi-byte characters as bytes, not characters", () => {
    // Under the char cap, over the byte cap: 4 bytes each.
    const emoji = "🙂".repeat(MAX_MESSAGE_BODY_BYTES / 4 + 1);

    expect(emoji.length).toBeLessThan(MAX_MESSAGE_BODY_BYTES);
    expect(exceedsMessageBodyBytes(Buffer.byteLength(emoji, "utf8"))).toBe(true);
  });

  it("refuses a dump split across parts", () => {
    const parts = Array.from({ length: 4 }, () => ({
      type: "text",
      text: "x".repeat(MAX_MESSAGE_CHARS / 2),
    }));

    expect(checkMessageParts(parts)).toBe("too_long");
  });

  it("refuses too many parts", () => {
    const parts = Array.from({ length: MAX_MESSAGE_PARTS + 1 }, () => ({
      type: "text",
      text: "x",
    }));

    expect(checkMessageParts(parts)).toBe("too_many_parts");
    expect(checkMessageParts(parts.slice(0, MAX_MESSAGE_PARTS))).toBeNull();
  });

  it("leaves a shape that isn't a parts array to the schema", () => {
    expect(checkMessageParts(undefined)).toBeNull();
    expect(checkMessageParts("nope")).toBeNull();
  });

  it("lets text parts through and refuses every other part type", () => {
    expect(
      hasOnlyTextParts([
        { type: "text", text: "hi" },
        { type: "text", text: "there" },
      ])
    ).toBe(true);
    expect(hasOnlyTextParts([])).toBe(true);

    const refused = [
      { type: "file", url: "http://example.internal/x", mediaType: "text/plain" },
      { type: "source-url", sourceId: "s1", url: "http://example.internal/x" },
      { type: "data-anything", data: {} },
      { type: "tool-get_run", toolCallId: "t1", state: "input-available", input: {} },
      { type: "dynamic-tool", toolName: "x", toolCallId: "t1", state: "input-available" },
      { type: "reasoning", text: "x" },
      { type: "something-new" },
      { text: "no type" },
      null,
      "text",
    ];
    for (const part of refused) {
      expect(hasOnlyTextParts([{ type: "text", text: "hi" }, part])).toBe(false);
    }
  });

  it("passes a turn with no parts and refuses parts that aren't an array", () => {
    expect(hasOnlyTextParts(undefined)).toBe(true);
    expect(hasOnlyTextParts("nope")).toBe(false);
    expect(hasOnlyTextParts(null)).toBe(false);
    expect(hasOnlyTextParts({ 0: { type: "file", url: "http://example.internal/x" } })).toBe(false);
  });

  it("reads the declared size, or nothing when it isn't declared", () => {
    expect(declaredBodyBytes(new Headers({ "content-length": "1234" }))).toBe(1234);
    expect(declaredBodyBytes(new Headers())).toBeNull();
    expect(declaredBodyBytes(new Headers({ "content-length": "nope" }))).toBeNull();
    // An undeclared size can't be refused here; the body's own length is.
    expect(exceedsMessageBodyBytes(null)).toBe(false);
  });
});

describe("messageCountAnnouncement", () => {
  it("says nothing at all for a normal message", () => {
    expect(messageCountAnnouncement(0)).toBe("");
    expect(messageCountAnnouncement(MESSAGE_CHARS_WARN_AT - 1)).toBe("");
  });

  it("speaks up on reaching the warning point, and again on the limit", () => {
    expect(messageCountAnnouncement(MESSAGE_CHARS_WARN_AT)).toBe(
      `${MAX_MESSAGE_CHARS - MESSAGE_CHARS_WARN_AT} characters left`
    );
    expect(messageCountAnnouncement(MAX_MESSAGE_CHARS)).toBe(MESSAGE_LIMIT_REACHED_ANNOUNCEMENT);
  });

  it("changes rarely enough to be worth listening to", () => {
    const spoken = new Set<string>();
    let changes = 0;
    let previous = messageCountAnnouncement(MESSAGE_CHARS_WARN_AT - 1);

    for (let length = MESSAGE_CHARS_WARN_AT - 1; length <= MAX_MESSAGE_CHARS; length++) {
      const announcement = messageCountAnnouncement(length);
      if (announcement !== previous) changes++;
      previous = announcement;
      if (announcement) spoken.add(announcement);
    }

    // One per step across the warning band, plus the limit itself.
    const expected = (MAX_MESSAGE_CHARS - MESSAGE_CHARS_WARN_AT) / MESSAGE_ANNOUNCE_STEP + 1;
    expect(spoken.size).toBe(expected);
    expect(changes).toBe(expected);
    expect(spoken).toContain(MESSAGE_LIMIT_REACHED_ANNOUNCEMENT);
  });

  it("steps down through the band in order", () => {
    // Typing one character can only ever move the announcement forward.
    const seen: string[] = [];
    for (let length = MESSAGE_CHARS_WARN_AT; length <= MAX_MESSAGE_CHARS; length++) {
      const announcement = messageCountAnnouncement(length);
      if (seen.at(-1) !== announcement) seen.push(announcement);
    }

    expect(seen).toEqual([
      "800 characters left",
      "600 characters left",
      "400 characters left",
      "200 characters left",
      MESSAGE_LIMIT_REACHED_ANNOUNCEMENT,
    ]);
  });
});
