import { beforeEach, describe, expect, it, vi } from "vitest";
import { AIQueryTitleService } from "~/v3/services/aiQueryTitleService.server";

const { generateTextMock } = vi.hoisted(() => ({
  generateTextMock: vi.fn(),
}));

vi.mock("~/env.server", () => ({
  env: {
    OPENAI_API_KEY: "test-key",
  },
}));

vi.mock("ai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("ai")>();
  return {
    ...actual,
    generateText: generateTextMock,
  };
});

describe("AIQueryTitleService", () => {
  const service = new AIQueryTitleService({} as never);

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("rejects partial titles truncated at the token limit", async () => {
    generateTextMock.mockResolvedValueOnce({
      text: "Count daily",
      finishReason: "length",
    });

    const result = await service.generateTitle("SELECT count(*) FROM runs");

    expect(result).toEqual({
      success: false,
      error: "Generated title was truncated",
    });
  });

  it("returns the trimmed title when generation finishes normally", async () => {
    generateTextMock.mockResolvedValueOnce({
      text: "  Failed runs by hour  ",
      finishReason: "stop",
    });

    const result = await service.generateTitle("SELECT * FROM runs WHERE status = 'FAILED'");

    expect(result).toEqual({
      success: true,
      title: "Failed runs by hour",
    });
  });

  it("rejects empty titles when generation finishes normally", async () => {
    generateTextMock.mockResolvedValueOnce({
      text: "   ",
      finishReason: "stop",
    });

    const result = await service.generateTitle("SELECT 1");

    expect(result).toEqual({
      success: false,
      error: "No title generated",
    });
  });
});
