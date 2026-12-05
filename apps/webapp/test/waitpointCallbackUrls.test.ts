import { describe, expect, it } from "vitest";
import {
  omitWaitpointCallbackUrls,
  omitWaitpointCallbackUrlsFromText,
  removePrivateProperties,
} from "~/v3/eventRepository/common.server";
import { withWaitpointUrlForAbility } from "~/utils/waitpointTokenUrl";

const callbackUrl =
  "https://api.example.com/api/v1/waitpoints/tokens/waitpoint_abc123/callback/0f1e2d3c4b5a";

describe("removePrivateProperties", () => {
  it("keeps public attributes and drops private ones and waitpoint callback URLs", () => {
    expect(
      removePrivateProperties({
        id: "waitpoint_abc123",
        isCached: false,
        url: callbackUrl,
        "http.url": "https://example.com/api/v1/waitpoints/tokens",
        $private: "x",
        "ctx.run.id": "run_1",
        links: ["https://example.com", callbackUrl],
      })
    ).toEqual({
      id: "waitpoint_abc123",
      isCached: false,
      "http.url": "https://example.com/api/v1/waitpoints/tokens",
      links: ["https://example.com"],
    });
  });
});

describe("omitWaitpointCallbackUrls", () => {
  it("drops waitpoint callback URLs at any depth and keeps everything else", () => {
    expect(
      omitWaitpointCallbackUrls({
        id: "waitpoint_abc123",
        url: callbackUrl,
        nested: { webhook: callbackUrl, name: "approval" },
        tags: ["a", "b"],
        urls: ["https://example.com", callbackUrl],
        items: [{ url: callbackUrl, name: "first" }],
      })
    ).toEqual({
      id: "waitpoint_abc123",
      nested: { name: "approval" },
      tags: ["a", "b"],
      urls: ["https://example.com"],
      items: [{ name: "first" }],
    });
  });
});

describe("omitWaitpointCallbackUrlsFromText", () => {
  it("returns stored attribute text without waitpoint callback URLs", () => {
    const text = JSON.stringify({ id: "waitpoint_abc123", isCached: false, url: callbackUrl });

    expect(JSON.parse(omitWaitpointCallbackUrlsFromText(text))).toEqual({
      id: "waitpoint_abc123",
      isCached: false,
    });
  });

  it("leaves other attribute text unchanged", () => {
    const text = '{"id":"waitpoint_abc123","http.url":"https://example.com/callback/1"}';

    expect(omitWaitpointCallbackUrlsFromText(text)).toBe(text);
  });
});

describe("withWaitpointUrlForAbility", () => {
  const token = { id: "waitpoint_abc123", url: callbackUrl, status: "WAITING" };
  const abilityFor = (writable: string[]) => ({
    can: (action: string, resource: unknown) =>
      action === "write" &&
      writable.includes((resource as { type: string; id?: string }).id ?? "*"),
  });

  it("keeps the url for callers that can write the waitpoint", () => {
    expect(withWaitpointUrlForAbility(abilityFor(["waitpoint_abc123"]), token)).toEqual(token);
  });

  it("returns an empty url for callers that can only read it", () => {
    expect(withWaitpointUrlForAbility(abilityFor([]), token)).toEqual({ ...token, url: "" });
  });
});
