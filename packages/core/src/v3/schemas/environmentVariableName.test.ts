import { describe, expect, it } from "vitest";
import {
  CreateEnvironmentVariableRequestBody,
  ImportEnvironmentVariablesRequestBody,
} from "./api.js";

describe("environment variable name validation", () => {
  it.each(["TOKEN=abc", "DB URL", "MY-KEY", "A.B", "", "a b"])(
    "rejects create with invalid name %j",
    (name) => {
      expect(CreateEnvironmentVariableRequestBody.safeParse({ name, value: "v" }).success).toBe(
        false
      );
    }
  );

  it.each(["TOKEN", "MY_KEY2", "_PRIVATE", "A1"])("accepts create with valid name %j", (name) => {
    expect(CreateEnvironmentVariableRequestBody.safeParse({ name, value: "v" }).success).toBe(
      true
    );
  });

  it("rejects import with an invalid variable name", () => {
    expect(
      ImportEnvironmentVariablesRequestBody.safeParse({ variables: { "TOKEN=abc": "xyz" } })
        .success
    ).toBe(false);
    expect(
      ImportEnvironmentVariablesRequestBody.safeParse({ variables: { "DB URL": "postgres://x" } })
        .success
    ).toBe(false);
  });

  it("rejects import with an invalid parent variable name", () => {
    expect(
      ImportEnvironmentVariablesRequestBody.safeParse({
        variables: { OK: "v" },
        parentVariables: { "MY-KEY": "v" },
      }).success
    ).toBe(false);
  });

  it("accepts import with valid names", () => {
    expect(
      ImportEnvironmentVariablesRequestBody.safeParse({
        variables: { TOKEN: "abc=xyz" },
        parentVariables: { MY_KEY2: "v" },
        override: true,
      }).success
    ).toBe(true);
  });
});
