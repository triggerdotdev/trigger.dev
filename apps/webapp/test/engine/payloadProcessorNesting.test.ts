import { describe, expect, it, vi } from "vitest";

vi.mock("~/v3/objectStore.server", () => ({ uploadPacketToObjectStore: vi.fn() }));
vi.mock("~/env.server", () => ({
  env: { TASK_PAYLOAD_OFFLOAD_THRESHOLD: 512 * 1024, OBJECT_STORE_DEFAULT_PROTOCOL: undefined },
}));
vi.mock("~/v3/tracer.server", () => ({
  startActiveSpan: vi.fn(async (_name: string, fn: (span: any) => any) =>
    fn({ setAttribute: vi.fn() })
  ),
}));

import { DefaultPayloadProcessor } from "../../app/runEngine/concerns/payloads.server";
import { ServiceValidationError } from "../../app/v3/services/common.server";
import type { TriggerTaskRequest } from "../../app/runEngine/types";

function nested(depth: number) {
  let value: Record<string, unknown> = {};
  for (let i = 0; i < depth; i++) value = { a: value };
  return value;
}

function request(payload: unknown) {
  return {
    friendlyId: "run_test",
    body: { payload },
    environment: {},
  } as unknown as TriggerTaskRequest;
}

describe("DefaultPayloadProcessor", () => {
  // Catches: a payload nested too deeply overflowed JSON.stringify with a RangeError that
  // surfaced from the trigger route as a 500 instead of a 400.
  it("rejects a payload too deeply nested to serialize with a 400", async () => {
    const error = await new DefaultPayloadProcessor()
      .process(request(nested(10_000)))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ServiceValidationError);
    expect(error).toMatchObject({
      message: "Payload is too deeply nested to serialize",
      status: 400,
    });
  });

  it("still serializes a normal payload", async () => {
    const packet = await new DefaultPayloadProcessor().process(request({ hello: "world" }));
    expect(packet).toEqual({ data: '{"hello":"world"}', dataType: "application/json" });
  });
});
