import { describe, expect, it } from "vitest";
import { slackConnectHiddenItemId, slackConnectState } from "~/components/slackConnectState";

describe("slackConnectState", () => {
  it("offers nothing without the feature flag, whatever the plan", () => {
    expect(slackConnectState({ support: "slack", hasAccess: false, connected: false }).offer).toBe(
      undefined
    );
    expect(
      slackConnectState({ support: "community", hasAccess: false, connected: false }).offer
    ).toBe(undefined);
  });

  it("offers nothing without billing (self-hosted)", () => {
    expect(slackConnectState({ support: undefined, hasAccess: true, connected: false }).offer).toBe(
      undefined
    );
  });

  it("offers an invite on plans with Slack support and an upgrade on the rest", () => {
    expect(slackConnectState({ support: "slack", hasAccess: true, connected: false })).toEqual({
      offer: "invite",
      connected: false,
    });
    expect(slackConnectState({ support: "community", hasAccess: true, connected: false })).toEqual({
      offer: "upgrade",
      connected: false,
    });
  });

  it("keeps a connected org connected after a downgrade, with no invite", () => {
    expect(slackConnectState({ support: "community", hasAccess: true, connected: true })).toEqual({
      offer: "upgrade",
      connected: true,
    });
  });

  it("keys the side menu dismissal per org, inside the preference key limit", () => {
    const a = slackConnectHiddenItemId("cm1abcdefghijklmnopqrstuv");
    expect(a).not.toBe(slackConnectHiddenItemId("cm2abcdefghijklmnopqrstuv"));
    expect(a.length).toBeLessThanOrEqual(64);
  });
});
