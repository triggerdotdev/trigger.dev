import { describe, expect, it } from "vitest";
import { parseSessionStreamEntityId } from "~/presenters/v3/sessionStreamEntityId";

describe("parseSessionStreamEntityId", () => {
  it("parses a standard session-stream entity id without colons", () => {
    expect(parseSessionStreamEntityId("sess_123::out")).toEqual({
      sessionId: "sess_123",
      channel: undefined,
      io: "out",
    });
  });

  it("preserves colons in sessionId when channel is empty", () => {
    expect(parseSessionStreamEntityId("clerk:user_XXXX:v2::out")).toEqual({
      sessionId: "clerk:user_XXXX:v2",
      channel: undefined,
      io: "out",
    });
  });

  it("preserves colons in sessionId when channel is present", () => {
    expect(parseSessionStreamEntityId("clerk:user_XXXX:v2:chat:in")).toEqual({
      sessionId: "clerk:user_XXXX:v2",
      channel: "chat",
      io: "in",
    });
  });

  it("strips the runFriendlyId prefix from input-channel spans while preserving colons", () => {
    expect(parseSessionStreamEntityId("run_123:sess_abc::in", "run_123")).toEqual({
      sessionId: "sess_abc",
      channel: undefined,
      io: "in",
    });

    expect(parseSessionStreamEntityId("run_123:clerk:user_XXXX:v2:chat:in", "run_123")).toEqual({
      sessionId: "clerk:user_XXXX:v2",
      channel: "chat",
      io: "in",
    });
  });

  it("returns null for malformed ids or invalid io direction", () => {
    expect(parseSessionStreamEntityId("::out")).toBeNull();
    expect(parseSessionStreamEntityId("run_123:::in", "run_123")).toBeNull();
    expect(parseSessionStreamEntityId("sess_123:out")).toBeNull();
    expect(parseSessionStreamEntityId("sess_123::err")).toBeNull();
  });
});
