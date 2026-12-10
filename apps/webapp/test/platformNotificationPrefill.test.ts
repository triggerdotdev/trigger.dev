// Prefill links are built outside the webapp (bufo-dev), so this pins the wire format
// both sides rely on: base64url JSON, https-only URLs, unknown keys rejected.
import { describe, expect, it } from "vitest";
import { parseNotificationPrefill } from "~/services/platformNotificationPrefill";

const encodeRaw = (value: unknown) =>
  Buffer.from(JSON.stringify(value), "utf8").toString("base64url");

const opts = {
  now: new Date("2026-12-08T10:00:00.000Z"),
  appOrigins: ["https://admin.example.com"],
};
const parse = (value: unknown) => parseNotificationPrefill(encodeRaw(value), opts);

describe("parseNotificationPrefill", () => {
  it("decodes a full changelog card prefill", () => {
    const prefill = {
      surface: "WEBAPP" as const,
      payloadType: "card" as const,
      scope: "GLOBAL" as const,
      adminLabel: "Changelog: session-trace",
      title: "See a whole agent session on one timeline",
      description: "Every run on one timeline.",
      image: "https://trigger.dev/changelog/session-trace/session-trace-run.png",
      actionUrl: "https://trigger.dev/changelog/session-trace",
      dismissOnAction: true,
    };

    expect(parse({ ...prefill, endsInDays: 14 })).toEqual({
      status: "valid",
      prefill: {
        ...prefill,
        startsAt: new Date("2026-12-08T10:00:00.000Z"),
        endsAt: new Date("2026-12-22T10:00:00.000Z"),
      },
    });
  });

  it("accepts a partial prefill", () => {
    expect(parse({ title: "T", description: "D" })).toEqual({
      status: "valid",
      prefill: { title: "T", description: "D" },
    });
  });

  it("rounds an absolute end up to the minute", () => {
    expect(parse({ endsAt: "2026-12-21T10:00:45.000Z" })).toMatchObject({
      prefill: { endsAt: new Date("2026-12-21T10:01:00.000Z") },
    });
  });

  it("defaults the type from the surface and rejects mismatched pairs", () => {
    expect(parse({ surface: "CLI" })).toMatchObject({ prefill: { payloadType: "info" } });
    expect(parse({ surface: "CLI", payloadType: "card" })).toEqual({ status: "invalid" });
  });

  it("rejects non-https, malformed and same-app images", () => {
    expect(parse({ image: "http://example.com/a.png" })).toEqual({ status: "invalid" });
    expect(parse({ image: "not a url" })).toEqual({ status: "invalid" });
    expect(parse({ image: "https://admin.example.com/logout" })).toEqual({ status: "invalid" });
  });

  it("rejects unknown keys, both end styles and undecodable input", () => {
    expect(parse({ userId: "u_1" })).toEqual({ status: "invalid" });
    expect(parse({ endsAt: "2026-12-21T10:00:00.000Z", endsInDays: 3 })).toEqual({
      status: "invalid",
    });
    expect(parseNotificationPrefill("not-json", opts)).toEqual({ status: "invalid" });
  });

  it("treats a missing param as no prefill", () => {
    expect(parseNotificationPrefill(null, opts)).toEqual({ status: "none" });
  });
});
