import { describe, expect, it, vi } from "vitest";

vi.mock("~/v3/objectStore.server", () => ({
  uploadPacketToObjectStore: vi.fn(),
  hasObjectStoreClient: vi.fn(() => false),
}));
vi.mock("~/env.server", () => ({
  env: { TASK_PAYLOAD_OFFLOAD_THRESHOLD: 512 * 1024, OBJECT_STORE_DEFAULT_PROTOCOL: undefined },
}));
vi.mock("~/v3/tracer.server", () => ({
  startActiveSpan: vi.fn(async (_name: string, fn: (span: any) => any) =>
    fn({ setAttribute: vi.fn() })
  ),
}));

import { BatchPayloadProcessor } from "../../app/runEngine/concerns/batchPayloads.server";
import { stringifyPayload } from "../../app/runEngine/concerns/payloads.server";
import { ServiceValidationError } from "../../app/v3/services/common.server";
import type { AuthenticatedEnvironment } from "../../app/services/apiAuth.server";

function nested(depth: number) {
  let value: Record<string, unknown> = {};
  for (let i = 0; i < depth; i++) value = { a: value };
  return value;
}

const tooDeep = {
  message: "Payload is too deeply nested to serialize",
  status: 400,
};

describe("batch payload serialization", () => {
  // Catches: a streamed batch item with a deeply nested object payload overflowed
  // JSON.stringify with a RangeError (a 500) instead of a 400.
  it("BatchPayloadProcessor rejects a too deeply nested item with a 400", async () => {
    const error = await new BatchPayloadProcessor()
      .process(nested(10_000), "application/json", "batch_1", 0, {} as AuthenticatedEnvironment)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ServiceValidationError);
    expect(error).toMatchObject(tooDeep);
  });

  it("BatchPayloadProcessor still passes a normal item through", async () => {
    const result = await new BatchPayloadProcessor().process(
      { hello: "world" },
      "application/json",
      "batch_1",
      0,
      {} as AuthenticatedEnvironment
    );
    expect(result).toMatchObject({ payloadType: "application/json", wasOffloaded: false });
  });

  // Catches: the v2 batch trigger serializes all items with this helper; a deeply nested item
  // overflowed JSON.stringify there with a RangeError (a 500) instead of a 400.
  it("stringifyPayload rejects a too deeply nested batch body with a 400", () => {
    let error: unknown;
    try {
      stringifyPayload([{ task: "t", payload: nested(10_000) }]);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ServiceValidationError);
    expect(error).toMatchObject(tooDeep);
  });

  it("stringifyPayload rethrows errors that aren't stack overflows", () => {
    expect(() => stringifyPayload({ n: 1n })).toThrow(TypeError);
  });
});
