import { z } from "zod";

type GatewayModel = {
  bedrockId: string;
  // Sent when the caller sets no output limit, and the most a caller may ask for. Bounds the
  // cost of one call, which is otherwise only known after it finishes.
  maxOutputTokens: number;
};

export const models = new Map<string, GatewayModel>([
  ["trigger/glm-4.7-flash", { bedrockId: "zai.glm-4.7-flash", maxOutputTokens: 16_384 }],
]);

// OpenAI clients send null for unset options; treat it as omitted.
const unsetAsUndefined = <T>(value: T | null | undefined) => value ?? undefined;
const OutputLimit = z.number().int().positive().nullish().transform(unsetAsUndefined);

const ChatRequest = z
  .object({
    model: z.string(),
    stream: z.boolean().nullish().transform(unsetAsUndefined),
    stream_options: z.object({ include_usage: z.boolean().optional() }).passthrough().nullish(),
    max_tokens: OutputLimit,
    max_completion_tokens: OutputLimit,
  })
  .passthrough();

export function prepareCompletion(value: unknown) {
  const parsed = ChatRequest.safeParse(value);
  if (!parsed.success) return { ok: false as const, message: "Invalid chat completion request" };
  const {
    model: publicModel,
    stream_options: streamOptions,
    max_tokens: maxTokens,
    max_completion_tokens: maxCompletionTokens,
    ...body
  } = parsed.data;
  const model = models.get(publicModel);
  if (!model) return { ok: false as const, message: "Unknown model" };
  const cap = (limit: number) => Math.min(limit, model.maxOutputTokens);
  return {
    ok: true as const,
    publicModel,
    includeUsage: streamOptions?.include_usage === true,
    body: {
      ...body,
      model: model.bedrockId,
      // Keep whichever limit field the caller used; set max_tokens when they used neither.
      ...(maxTokens !== undefined || maxCompletionTokens === undefined
        ? { max_tokens: cap(maxTokens ?? model.maxOutputTokens) }
        : {}),
      ...(maxCompletionTokens !== undefined && { max_completion_tokens: cap(maxCompletionTokens) }),
      ...(body.stream && { stream_options: { ...streamOptions, include_usage: true } }),
    },
  };
}
