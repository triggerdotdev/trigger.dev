import { describe, expect, it } from "vitest";
import { createBufferObjectStoreClient } from "~/v3/buffer/bufferObjectStoreClient.server";

const expressConfig = {
  baseUrl: "https://s3.us-east-1.amazonaws.com",
  bucket: "packets--use1-az4--x-s3",
  region: "us-east-1",
  requestTimeoutMs: 5_000,
};

type SdkClient = {
  middlewareStack: { add: (middleware: unknown, options: Record<string, unknown>) => void };
};

function sdkClientOf(store: unknown) {
  return (store as { client: SdkClient }).client;
}

describe("Buffer object store client on S3 Express", () => {
  // Catches: a CreateSession that fails with a 5xx staying cached in the SDK, so the client fails
  // every later request until the process restarts.
  it("swaps in a fresh client after a failure with a 5xx status", async () => {
    const store = createBufferObjectStoreClient(expressConfig);
    const first = sdkClientOf(store);
    first.middlewareStack.add(
      () => async () => {
        throw Object.assign(new Error("ServiceUnavailable"), {
          $metadata: { httpStatusCode: 503 },
        });
      },
      { step: "initialize", priority: "low", name: "failSession" }
    );

    await expect(store.getObjectIfExists("k")).rejects.toThrow("ServiceUnavailable");
    expect(sdkClientOf(store)).not.toBe(first);
  });
});
