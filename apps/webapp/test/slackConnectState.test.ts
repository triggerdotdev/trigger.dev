import { describe, expect, it } from "vitest";
import { slackConnectState } from "~/components/slackConnectState";

describe("slackConnectState", () => {
  it("offers nothing without the feature flag, whatever the plan", () => {
    expect(
      slackConnectState({ support: "slack", hasAccess: false, connected: false, archived: false })
        .offer
    ).toBe(undefined);
    expect(
      slackConnectState({
        support: "community",
        hasAccess: false,
        connected: false,
        archived: false,
      }).offer
    ).toBe(undefined);
  });

  it("offers nothing without billing (self-hosted)", () => {
    expect(
      slackConnectState({ support: undefined, hasAccess: true, connected: false, archived: false })
        .offer
    ).toBe(undefined);
  });

  it("offers an invite on plans with Slack support and an upgrade on the rest", () => {
    expect(
      slackConnectState({ support: "slack", hasAccess: true, connected: false, archived: false })
    ).toEqual({
      offer: "invite",
      connected: false,
      archived: false,
    });
    expect(
      slackConnectState({
        support: "community",
        hasAccess: true,
        connected: false,
        archived: false,
      })
    ).toEqual({
      offer: "upgrade",
      connected: false,
      archived: false,
    });
  });

  it("keeps a connected org connected after a downgrade, with no invite", () => {
    expect(
      slackConnectState({ support: "community", hasAccess: true, connected: true, archived: false })
    ).toEqual({
      offer: "upgrade",
      connected: true,
      archived: false,
    });
  });

  it("asks an org with an archived channel to contact us: an invite to it can't work", () => {
    expect(
      slackConnectState({ support: "slack", hasAccess: true, connected: false, archived: true })
    ).toEqual({
      offer: "contact",
      connected: false,
      archived: true,
    });
  });

  it("still offers the upgrade when the channel was archived after a downgrade", () => {
    expect(
      slackConnectState({ support: "community", hasAccess: true, connected: false, archived: true })
    ).toEqual({ offer: "upgrade", connected: false, archived: true });
  });
});
