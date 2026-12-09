import { describe, expect, it, vi } from "vitest";
import { encryptSecret } from "~/services/secrets/secretStore.server";
import { resolveEncryptionKeyring } from "~/utils/encryptionKeyring.server";
import {
  deliverWebhookPayload,
  deliveryFailureAttributes,
  SkipRetryError,
  toSlackSendError,
} from "./alertTransport.server";
import { UnsafeWebhookUrlError, type safeWebhookFetch } from "./safeWebhookFetch.server";

const ENCRYPTION_KEYRING = resolveEncryptionKeyring(undefined, "0123456789abcdef0123456789abcdef");

async function makeSecret() {
  return encryptSecret(ENCRYPTION_KEYRING, "whsec_test");
}

function fetchWebhookReturning(response: Response): typeof safeWebhookFetch {
  return vi.fn().mockResolvedValue(response);
}

describe("deliverWebhookPayload", () => {
  it.each([401, 403, 404, 410])("throws SkipRetryError on a permanent %d", async (status) => {
    await expect(
      deliverWebhookPayload({
        url: "https://example.com/webhook",
        secret: await makeSecret(),
        encryptionKey: ENCRYPTION_KEYRING,
        rawPayload: "{}",
        fetchWebhook: fetchWebhookReturning(new Response(null, { status })),
      })
    ).rejects.toThrow(SkipRetryError);
  });

  it("throws SkipRetryError on an unsafe webhook URL", async () => {
    await expect(
      deliverWebhookPayload({
        url: "http://127.0.0.1/webhook",
        secret: await makeSecret(),
        encryptionKey: ENCRYPTION_KEYRING,
        rawPayload: "{}",
        fetchWebhook: vi.fn().mockRejectedValue(new UnsafeWebhookUrlError("private address")),
      })
    ).rejects.toThrow(SkipRetryError);
  });

  it("throws a retryable Error (not SkipRetryError) on a 5xx response", async () => {
    const promise = deliverWebhookPayload({
      url: "https://example.com/webhook",
      secret: await makeSecret(),
      encryptionKey: ENCRYPTION_KEYRING,
      rawPayload: "{}",
      fetchWebhook: fetchWebhookReturning(
        new Response(null, { status: 500, statusText: "Internal Server Error" })
      ),
    });

    await expect(promise).rejects.toThrow();
    await expect(promise).rejects.not.toBeInstanceOf(SkipRetryError);
  });

  it.each([400, 408, 422, 425, 429])(
    "treats status %d as retryable, not SkipRetryError",
    async (status) => {
      const promise = deliverWebhookPayload({
        url: "https://example.com/webhook",
        secret: await makeSecret(),
        encryptionKey: ENCRYPTION_KEYRING,
        rawPayload: "{}",
        fetchWebhook: fetchWebhookReturning(new Response(null, { status })),
      });

      await expect(promise).rejects.toThrow();
      await expect(promise).rejects.not.toBeInstanceOf(SkipRetryError);
    }
  );
});

describe("deliveryFailureAttributes", () => {
  const channel = { id: "chan_1", type: "SLACK" };

  async function webhookError(status: number) {
    return deliverWebhookPayload({
      url: "https://example.com/webhook",
      secret: await makeSecret(),
      encryptionKey: ENCRYPTION_KEYRING,
      rawPayload: "{}",
      fetchWebhook: fetchWebhookReturning(new Response(null, { status })),
    }).catch((e) => e);
  }

  async function webhookRejecting(error: Error) {
    return deliverWebhookPayload({
      url: "https://example.com/webhook",
      secret: await makeSecret(),
      encryptionKey: ENCRYPTION_KEYRING,
      rawPayload: "{}",
      fetchWebhook: vi.fn().mockRejectedValue(error),
    }).catch((e) => e);
  }

  const timeout = () =>
    new DOMException("The operation was aborted due to timeout", "TimeoutError");
  const slackPlatformError = (code: string) =>
    Object.assign(new Error("x"), {
      code: "slack_webapi_platform_error",
      data: { error: code },
    });

  it.each([
    ["transport reason", () => webhookError(429), "http_429"],
    [
      "slack platform code",
      async () =>
        toSlackSendError(
          Object.assign(new Error("x"), {
            code: "slack_webapi_platform_error",
            data: { error: "channel_not_found" },
          })
        ),
      "channel_not_found",
    ],
    ["permanent status 401", () => webhookError(401), "http_401"],
    ["permanent status 403", () => webhookError(403), "http_403"],
    ["permanent status 404", () => webhookError(404), "http_404"],
    ["permanent status 410", () => webhookError(410), "http_410"],
    ["unsafe url", () => webhookRejecting(new UnsafeWebhookUrlError("private")), "unsafe_url"],
    [
      "slack invalid blocks",
      () => toSlackSendError(slackPlatformError("invalid_blocks")),
      "invalid_blocks",
    ],
    [
      "slack account inactive",
      () => toSlackSendError(slackPlatformError("account_inactive")),
      "account_inactive",
    ],
    ["webhook timeout", () => webhookRejecting(timeout()), "timeout"],
    [
      "webhook timeout wrapped in AbortError",
      () =>
        webhookRejecting(
          Object.assign(new Error("aborted"), { name: "AbortError", cause: timeout() })
        ),
      "timeout",
    ],
    [
      "other abort stays unlabelled",
      () => webhookRejecting(new DOMException("x", "AbortError")),
      "DOMException",
    ],
    [
      "abort with cause code",
      async () => Object.assign(new Error("x"), { cause: { code: "ENOTFOUND" } }),
      "Error ENOTFOUND",
    ],
  ])("maps %s to reason, channel type and id", async (_name, makeError, reason) => {
    expect(deliveryFailureAttributes(await makeError(), channel)).toEqual({
      alert_failure_reason: reason,
      alert_channel_type: "SLACK",
      alert_channel_id: "chan_1",
    });
  });
});
