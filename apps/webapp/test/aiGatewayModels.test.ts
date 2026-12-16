import { describe, expect, it } from "vitest";
import { models, prepareCompletion } from "~/services/aiGateway/models";

const model = "trigger/glm-4.7-flash";
const ceiling = models.get(model)!.maxOutputTokens;
const messages = [{ role: "user", content: "hello" }];

describe("gateway model selection", () => {
  it("requests upstream usage without opting the client into usage chunks", () => {
    const request = {
      model,
      messages,
      stream: true,
      stream_options: { include_usage: false, include_obfuscation: true },
    };
    expect(prepareCompletion(request)).toEqual({
      ok: true,
      publicModel: model,
      includeUsage: false,
      body: {
        ...request,
        model: "zai.glm-4.7-flash",
        max_tokens: ceiling,
        stream_options: { include_usage: true, include_obfuscation: true },
      },
    });
    expect(prepareCompletion({ ...request, model: "unlisted/model" }).ok).toBe(false);
  });

  it("caps the output limit at the model's ceiling", () => {
    const body = (request: Record<string, unknown>) => {
      const result = prepareCompletion({ model, messages, ...request });
      if (!result.ok) throw new Error(result.message);
      return result.body;
    };
    expect(body({ max_tokens: 100 }).max_tokens).toBe(100);
    expect(body({ max_tokens: ceiling * 10 }).max_tokens).toBe(ceiling);
    const completion = body({ max_completion_tokens: ceiling * 10 });
    expect(completion.max_completion_tokens).toBe(ceiling);
    expect(completion).not.toHaveProperty("max_tokens");
    expect(prepareCompletion({ model, messages, max_tokens: -1 }).ok).toBe(false);
    const unset = body({ stream: null, max_tokens: null, max_completion_tokens: null });
    expect(unset.max_tokens).toBe(ceiling);
    expect(JSON.parse(JSON.stringify(unset))).not.toHaveProperty("stream");
  });
});
