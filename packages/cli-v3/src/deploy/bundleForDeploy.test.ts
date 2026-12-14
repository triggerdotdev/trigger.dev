import { describe, expect, it } from "vitest";
import { serverBundleEnv, stringBuildEnvVars } from "./bundleForDeploy.js";

describe("serverBundleEnv", () => {
  // Catches: deploy bundling without the server's build variables, or allowing empty values
  // the project didn't allow (deploy passed both inline before the bundle step moved out)
  it.each([
    { allowEmptyEnvironmentVariableValues: true, allowsEmpty: true },
    { allowEmptyEnvironmentVariableValues: false, allowsEmpty: false },
    { allowEmptyEnvironmentVariableValues: undefined, allowsEmpty: false },
  ])(
    "hands the server's build variables to the bundle, allowing empty values: $allowEmptyEnvironmentVariableValues",
    ({ allowEmptyEnvironmentVariableValues, allowsEmpty }) => {
      const variables = { DATABASE_URL: "postgres://localhost/db", EMPTY: "" };

      expect(serverBundleEnv({ variables, allowEmptyEnvironmentVariableValues })).toEqual({
        envVars: { DATABASE_URL: "postgres://localhost/db", EMPTY: "" },
        allowEmptyEnvironmentVariableValues: allowsEmpty,
      });
    }
  );
});

describe("stringBuildEnvVars", () => {
  // Catches: an extension's undefined build.env value reaching the remote build as a build arg
  it("keeps only the string values an extension set at runtime", () => {
    const env = {
      DATABASE_URL: "postgres://localhost/db",
      EMPTY: "",
      UNSET: undefined,
      COUNT: 3,
    } as unknown as Record<string, string>;

    expect(stringBuildEnvVars(env)).toEqual({ DATABASE_URL: "postgres://localhost/db", EMPTY: "" });
  });

  it("returns no variables when no extension set any", () => {
    expect(stringBuildEnvVars(undefined)).toEqual({});
  });
});
