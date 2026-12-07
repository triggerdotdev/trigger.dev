import { describe, expect, it } from "vitest";
import {
  collectInjectedMessageIds,
  injectedMessageIdsOf,
  injectedMessagesOf,
  isInjectionPart,
} from "../src/v3/chat-react.js";

import { injectedMessageIds } from "../src/v3/ai-shared.js";

const STEERING = "data-pending-message-injected";
const BACKGROUND = "data-background-injected";

describe("injectedMessageIds (the one reader of the marker's ids)", () => {
  it("is undefined for a chunk that is not the steering marker", () => {
    expect(injectedMessageIds(null)).toBeUndefined();
    expect(injectedMessageIds("text")).toBeUndefined();
    expect(injectedMessageIds({})).toBeUndefined();
    expect(injectedMessageIds({ type: "text-delta", delta: "hi" })).toBeUndefined();
    expect(injectedMessageIds({ type: BACKGROUND, data: { messageIds: ["m1"] } })).toBeUndefined();
  });

  it("returns the marker's own ids array", () => {
    const messageIds = ["m1", "m2"];

    expect(injectedMessageIds({ type: STEERING, data: { messageIds } })).toBe(messageIds);
  });

  it("is an empty list for a marker that names no ids array", () => {
    expect(injectedMessageIds({ type: STEERING })).toEqual([]);
    expect(injectedMessageIds({ type: STEERING, data: { messageIds: "m1" } })).toEqual([]);
  });
});

function assistantWith(type: string, data: unknown) {
  return { id: "a1", role: "assistant" as const, parts: [{ type, data }] } as any;
}

describe("pending injection marker helpers", () => {
  it("does not treat a background injection part as an injection point", () => {
    const part = { type: BACKGROUND, data: { messageIds: ["m1"], messages: [{ id: "m1" }] } };

    expect(isInjectionPart(part)).toBe(false);
    expect(injectedMessageIdsOf(part)).toEqual([]);
    expect(injectedMessagesOf(part)).toEqual([]);
    expect(collectInjectedMessageIds([assistantWith(BACKGROUND, part.data)])).toEqual([]);
  });

  it("treats a legacy steering marker as an injection point", () => {
    const data = { messageIds: ["m1"], messages: [{ id: "m1" }] };
    const part = { type: STEERING, data };

    expect(isInjectionPart(part)).toBe(true);
    expect(injectedMessageIdsOf(part)).toEqual(["m1"]);
    expect(injectedMessagesOf(part)).toEqual([{ id: "m1" }]);
    expect(collectInjectedMessageIds([assistantWith(STEERING, data)])).toEqual(["m1"]);
  });

  it("ignores injection parts on non-assistant messages", () => {
    const msg = {
      id: "u1",
      role: "user" as const,
      parts: [{ type: STEERING, data: { messageIds: ["m1"] } }],
    };

    expect(collectInjectedMessageIds([msg as any])).toEqual([]);
  });
});
