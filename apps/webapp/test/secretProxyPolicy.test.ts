import { describe, expect, test } from "vitest";
import {
  DEFAULT_PROXY_ALLOWED_HEADERS,
  intersectProxyPolicy,
  parseProxyConfig,
  parseProxyPolicyForm,
} from "~/services/secretProxy/placeholder.server";

describe("secret proxy policy", () => {
  test("a config without headers gets the default headers", () => {
    expect(parseProxyConfig({ allowedHosts: ["api.example.com"] })).toEqual({
      allowedHosts: ["api.example.com"],
      allowedHeaders: DEFAULT_PROXY_ALLOWED_HEADERS,
    });
  });

  test("invalid headers or unknown fields allow nothing", () => {
    for (const config of [
      { allowedHosts: ["api.example.com"], allowedHeaders: [] },
      { allowedHosts: ["api.example.com"], allowedHeaders: ["Authorization"] },
      { allowedHosts: ["api.example.com"], allowedHeaders: ["host"] },
      { allowedHosts: ["api.example.com"], allowedHeaders: ["x-trigger-run-token"] },
      { allowedHosts: ["api.example.com"], allowedHeaders: ["x-api-key", "x-api-key"] },
      { allowedHosts: ["api.example.com"], allowUrl: true },
    ]) {
      expect(parseProxyConfig(config)).toEqual({ allowedHosts: [], allowedHeaders: [] });
    }
  });

  test("a dashboard form names the field that is wrong", () => {
    expect(parseProxyPolicyForm("API.example.com", "Authorization, x-custom-key")).toEqual({
      policy: {
        allowedHosts: ["api.example.com"],
        allowedHeaders: ["authorization", "x-custom-key"],
      },
    });
    expect(parseProxyPolicyForm("https://api.example.com", "authorization")).toMatchObject({
      error: "domains",
    });
    for (const headers of ["", "host", "x-forwarded-for", "bad header"]) {
      expect(parseProxyPolicyForm("api.example.com", headers)).toMatchObject({
        error: "headers",
      });
    }
  });

  test("a branch keeps only what its parent also allows", () => {
    const parent = parseProxyConfig({
      allowedHosts: ["api.example.com", "other.example.com"],
      allowedHeaders: ["authorization", "x-custom-key"],
    });
    const child = parseProxyConfig({
      allowedHosts: ["api.example.com"],
      allowedHeaders: ["x-custom-key", "x-api-key"],
    });
    expect(intersectProxyPolicy(parent, child)).toEqual({
      allowedHosts: ["api.example.com"],
      allowedHeaders: ["x-custom-key"],
    });
  });
});
