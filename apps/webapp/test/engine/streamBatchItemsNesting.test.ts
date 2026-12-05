import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("~/db.server", () => ({ prisma: {}, $replica: {} }));

import { BatchId } from "@trigger.dev/core/v3/isomorphic";
import { BatchPayloadProcessor } from "../../app/runEngine/concerns/batchPayloads.server";
import { StreamBatchItemsService } from "../../app/runEngine/services/streamBatchItems.server";
import { ServiceValidationError } from "../../app/v3/services/common.server";
import { handleMetadataPacket } from "../../app/utils/packets";

function nested(depth: number) {
  let value: Record<string, unknown> = {};
  for (let i = 0; i < depth; i++) value = { a: value };
  return value;
}

const environment = {
  id: "env_1",
  type: "PRODUCTION",
  slug: "prod",
  organizationId: "org_1",
  projectId: "proj_1",
  organization: { id: "org_1", slug: "org-1", title: "Org" },
  project: { id: "proj_1", name: "Project" },
} as any;

const { id: batchId, friendlyId } = BatchId.generate();
let enqueueBatchItem: ReturnType<typeof vi.fn>;
let processPayload: ReturnType<typeof vi.fn>;

function service() {
  // A fake engine: only what streaming one item into a one-run batch touches.
  const engine = {
    runStore: {
      findBatchTaskRunById: async () => ({
        id: batchId,
        runtimeEnvironmentId: environment.id,
        status: "PENDING",
        sealed: false,
        runCount: 1,
        processingCompletedAt: null,
      }),
      updateManyBatchTaskRun: async () => ({ count: 1 }),
    },
    enqueueBatchItem,
    getBatchEnqueuedCount: async () => enqueueBatchItem.mock.calls.length,
  };
  return new StreamBatchItemsService({
    engine: engine as any,
    payloadProcessor: { process: processPayload } as any,
  });
}

async function stream(item: Record<string, unknown>) {
  return service()
    .call(environment, friendlyId, [{ index: 0, task: "t", ...item }][Symbol.iterator]() as any, {
      maxItemBytes: 1024 * 1024,
      concurrency: 1,
    })
    .catch((e: unknown) => e);
}

beforeEach(() => {
  enqueueBatchItem = vi.fn(async () => ({ enqueued: true }));
  const real = new BatchPayloadProcessor();
  processPayload = vi.fn((...args: Parameters<BatchPayloadProcessor["process"]>) =>
    real.process(...args)
  );
});

describe("streamed batch item nesting", () => {
  // Catches: a deep object payload with a non-JSON payloadType skipped the nesting guard and
  // reached the batch queue, which failed to write it (a 500) after marking the item enqueued.
  it("rejects a too deeply nested payload with a non-JSON payloadType before enqueueing", async () => {
    const error = await stream({
      payload: nested(10_000),
      options: { payloadType: "application/super+json" },
    });
    expect(error).toBeInstanceOf(ServiceValidationError);
    expect(error).toMatchObject({
      message: "Payload is too deeply nested to serialize",
      status: 400,
    });
    expect(enqueueBatchItem).not.toHaveBeenCalled();
  });

  // Catches: deep item options (e.g. metadata) passed validation and overflowed the batch queue's
  // JSON.stringify (a 500) after the item was already marked enqueued. Also: a large payload was
  // offloaded to the object store before the options were refused.
  it("rejects too deeply nested item options before uploading or enqueueing", async () => {
    const error = await stream({ payload: "{}", options: { metadata: nested(10_000) } });
    expect(error).toBeInstanceOf(ServiceValidationError);
    expect(error).toMatchObject({
      message: "Item options are too deeply nested to serialize",
      status: 400,
    });
    expect(processPayload).not.toHaveBeenCalled();
    expect(enqueueBatchItem).not.toHaveBeenCalled();
  });

  it("still enqueues a normal item", async () => {
    const result = await stream({
      payload: { hello: "world" },
      options: { payloadType: "application/super+json", metadata: { a: 1 } },
    });
    expect(result).toMatchObject({ sealed: true, itemsAccepted: 1 });
    expect(enqueueBatchItem).toHaveBeenCalledTimes(1);
  });
});

describe("trigger metadata nesting", () => {
  // Catches: deep options.metadata on trigger overflowed JSON.stringify with a raw RangeError (a 500).
  it("rejects too deeply nested metadata with a 400", () => {
    let error: unknown;
    try {
      handleMetadataPacket(nested(10_000), "application/json", 256_000);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ServiceValidationError);
    expect(error).toMatchObject({
      message: "Metadata is too deeply nested to serialize",
      status: 400,
    });
  });

  it("still serializes normal metadata", () => {
    expect(handleMetadataPacket({ a: 1 }, "application/json", 256_000)).toEqual({
      data: '{"a":1}',
      dataType: "application/json",
    });
  });
});
