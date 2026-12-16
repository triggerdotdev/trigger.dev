import { z } from "zod";
import { safeJsonParse } from "~/utils/json";

const Usage = z.object({
  prompt_tokens: z.number().int().nonnegative(),
  completion_tokens: z.number().int().nonnegative(),
});
export type TokenUsage = z.infer<typeof Usage>;

export function tokenUsage(value: unknown): TokenUsage | undefined {
  if (!value || typeof value !== "object" || !("usage" in value) || !value.usage) return;
  const parsed = Usage.safeParse(value.usage);
  return parsed.success ? parsed.data : undefined;
}

export function completionStream(
  body: ReadableStream<Uint8Array>,
  includeUsage: boolean,
  finish: (usage: TokenUsage | undefined, complete: boolean) => void
) {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let pending = "";
  let usage: TokenUsage | undefined;
  let done = false;

  function forward(frame: string, controller: TransformStreamDefaultController<Uint8Array>) {
    const data = frame
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
      .join("\n");
    if (data === "[DONE]") done = true;
    else if (data) {
      const chunk = safeJsonParse(data);
      const counts = tokenUsage(chunk);
      if (counts) {
        usage = counts;
        if (
          !includeUsage &&
          chunk &&
          typeof chunk === "object" &&
          "choices" in chunk &&
          Array.isArray(chunk.choices) &&
          chunk.choices.length === 0
        )
          return;
      }
    }
    controller.enqueue(encoder.encode(`${frame}\n\n`));
  }

  const transform = new TransformStream<Uint8Array, Uint8Array>({
    transform(bytes, controller) {
      const frames = (pending + decoder.decode(bytes, { stream: true })).split(/\r?\n\r?\n/);
      pending = frames.pop()!;
      for (const frame of frames) forward(frame, controller);
    },
    flush(controller) {
      pending += decoder.decode();
      if (pending.trim()) forward(pending, controller);
    },
  });
  void body.pipeTo(transform.writable).then(
    () => finish(usage, done),
    () => finish(usage, false)
  );
  return transform.readable;
}
