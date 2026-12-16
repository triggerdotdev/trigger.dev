import { describe, expect, it } from "vitest";
import { completionStream, type TokenUsage } from "~/services/aiGateway/completionStream";

describe("gateway completion stream", () => {
  it.each([false, true])(
    "meters usage across network boundaries (include_usage=%s)",
    async (includeUsage) => {
      const text = 'data: {"choices":[{"delta":{"content":"café"}}],"obfuscation":"abc"}';
      const notice = "event: notice\ndata: waiting for the model";
      const usage = { prompt_tokens: 13, completion_tokens: 4 };
      const final = `data: ${JSON.stringify({ choices: [], usage })}`;
      const bytes = new TextEncoder().encode(
        `${text}\r\n\r\n${notice}\r\n\r\n${final}\r\n\r\ndata: [DONE]\r\n\r\n`
      );
      let offset = 0;
      const input = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (offset === bytes.length) controller.close();
          else controller.enqueue(bytes.subarray(offset, ++offset));
        },
      });
      const event = Promise.withResolvers<{ usage?: TokenUsage; complete: boolean }>();
      const stream = completionStream(input, includeUsage, (usage, complete) =>
        event.resolve({ usage, complete })
      );
      expect(await new Response(stream).text()).toBe(
        [text, notice, ...(includeUsage ? [final] : []), "data: [DONE]", ""].join("\n\n")
      );
      expect(await event.promise).toEqual({ usage, complete: true });
    }
  );
});
