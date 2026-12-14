import { describe, expect, it } from "vitest";
import {
  cliReadsBuildEnvVars,
  cliVersionPolicyFor,
  evaluateCliVersion,
  DEFAULT_ENVVAR_AVAILABILITY_CLI_VERSION,
  parseCliVersionPolicy,
  parseEnvvarAvailabilityCliVersion,
} from "~/v3/cliVersionPolicy.server";
import { cliVersionLabel } from "~/v3/environmentVariables/cliVersionLabel";

const enforcedFrom = new Date("2027-01-15T00:00:00.000Z");
const policy = { minimum: "4.5.20", enforcedFrom };
const before = new Date("2027-01-14T23:59:59.000Z");

describe("evaluateCliVersion", () => {
  // Catches: comparing the enforcement date with the current time, which fails a deploy that started before it.
  it("rejects only deployments created on or after the enforcement date", () => {
    expect(evaluateCliVersion(policy, "4.5.19", before)).toBe("warn");
    expect(evaluateCliVersion(policy, "4.5.19", enforcedFrom)).toBe("reject");
  });

  // Catches: local 0.0.0 prerelease builds being rejected, or a real prerelease of an old version slipping through.
  it("passes 0.0.0 prereleases but not prereleases below the minimum", () => {
    expect(evaluateCliVersion(policy, "0.0.0-prerelease-20270101", enforcedFrom)).toBe("ok");
    expect(evaluateCliVersion(policy, "4.5.20-beta.1", enforcedFrom)).toBe("reject");
  });

  // Catches: a version that can't be read being rejected instead of left to the next gate.
  it("reports an unparseable version as unknown", () => {
    expect(evaluateCliVersion(policy, "4.5", enforcedFrom)).toBe("unknown");
  });
});

describe("parseCliVersionPolicy", () => {
  // Catches: a typo or a missing date in the env vars turning into rejections instead of no policy.
  it("turns the policy off without a valid minimum and date", () => {
    for (const raw of [
      { minimum: "4.5", enforcedFrom: "2027-01-15T00:00:00Z" },
      { minimum: "4.5.20" },
      { minimum: "4.5.20", enforcedFrom: "15/01/2027" },
    ]) {
      expect(parseCliVersionPolicy(raw)).toBeUndefined();
    }
  });
});

describe("cliVersionPolicyFor", () => {
  // Catches: the org flag pulling enforcement earlier, or a malformed flag exempting the org.
  it("only moves the enforcement date later", () => {
    const org = (deployCliVersionEnforcedFrom: string) => ({
      id: "org_cli_policy",
      featureFlags: { deployCliVersionEnforcedFrom },
    });
    const later = "2027-03-01T00:00:00.000Z";

    expect(cliVersionPolicyFor(org(later), policy)).toEqual({
      minimum: "4.5.20",
      enforcedFrom: new Date(later),
    });
    expect(cliVersionPolicyFor(org("2026-12-01T00:00:00Z"), policy)).toEqual(policy);
    expect(cliVersionPolicyFor(org("soon"), policy)).toEqual(policy);
  });
});

describe("parseEnvvarAvailabilityCliVersion", () => {
  it("uses 4.10.0 when unset or blank", () => {
    expect(DEFAULT_ENVVAR_AVAILABILITY_CLI_VERSION).toBe("4.10.0");
    expect(parseEnvvarAvailabilityCliVersion(undefined)).toBe("4.10.0");
    expect(parseEnvvarAvailabilityCliVersion("")).toBe("4.10.0");
    expect(parseEnvvarAvailabilityCliVersion("   ")).toBe("4.10.0");
  });

  // Catches: an override being ignored, or "v4.10.1" rendering as "CLI vv4.10.1".
  it("normalizes an override", () => {
    expect(parseEnvvarAvailabilityCliVersion(" v4.10.1 ")).toBe("4.10.1");
    expect(cliVersionLabel(parseEnvvarAvailabilityCliVersion("v4.10.1"))).toBe("CLI v4.10.1");
  });

  // Catches: a prerelease override losing its suffix.
  it("keeps a full version as written", () => {
    expect(parseEnvvarAvailabilityCliVersion("v4.10.1-rc.2")).toBe("4.10.1-rc.2");
  });

  // Catches: a typo stopping the webapp from booting, or being coerced to another version such as 4.0.0.
  it("falls back to 4.10.0 for a value that isn't a version", () => {
    expect(parseEnvvarAvailabilityCliVersion("latest")).toBe("4.10.0");
    expect(parseEnvvarAvailabilityCliVersion("4.l0.0")).toBe("4.10.0");
    // Catches: "4.9" letting CLIs 4.9.0 to 4.9.6 count as reading build variables.
    expect(parseEnvvarAvailabilityCliVersion("4.9")).toBe("4.10.0");
  });
});

describe("cliReadsBuildEnvVars", () => {
  // Catches: a CLI that still reads /envvars, or one that sent no usable version, treated as one
  // that reads build variables.
  it("counts only release versions at or above the minimum", () => {
    for (const version of ["4.9.7", "v4.9.7", "4.9.8-rc.1", "4.10.0-beta.1", "4.10.0", "5.0.0"]) {
      expect(cliReadsBuildEnvVars(version, "4.9.7"), version).toBe(true);
    }
    for (const version of ["4.9.6", "4.9.7-rc.1", "0.0.0-prerelease-1", "latest", "", null]) {
      expect(cliReadsBuildEnvVars(version, "4.9.7"), String(version)).toBe(false);
    }
    expect(cliReadsBuildEnvVars("4.9.7-rc.2", "4.9.7-rc.1")).toBe(true);
  });
});
