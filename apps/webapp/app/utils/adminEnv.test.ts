import { describe, expect, it } from "vitest";
import { adminEnvFor, withAdminEnvPrefix } from "./adminEnv";

describe("adminEnv", () => {
  it("shows test only for exactly test, prod otherwise", () => {
    expect(adminEnvFor("test")).toBe("test");
    expect(adminEnvFor("production")).toBe("prod");
    expect(adminEnvFor(undefined)).toBe("prod");
    expect(adminEnvFor("staging")).toBe("prod");
  });

  it("prefixes only when an admin env is set", () => {
    expect(withAdminEnvPrefix("Runs | Trigger.dev", "prod")).toBe("[PROD] Runs | Trigger.dev");
    expect(withAdminEnvPrefix("Runs | Trigger.dev", undefined)).toBe("Runs | Trigger.dev");
  });
});
