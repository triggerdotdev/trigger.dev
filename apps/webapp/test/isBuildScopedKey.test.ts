import { buildJwtAbility } from "@trigger.dev/plugins";
import { describe, expect, it } from "vitest";
import type { AuthenticationResult } from "~/services/apiAuth.server";
import { isBuildScopedKey } from "~/services/environmentVariableApiAccess.server";

function keyWith(scopes: string[]) {
  const ability = buildJwtAbility(scopes);
  const passed: string[] = [];
  const authentication = {
    type: "apiKey",
    result: {
      ok: true,
      ability: {
        can(action: string, resource: { type: string }) {
          const allowed = ability.can(action, resource);
          if (allowed) passed.push(`${action}:${resource.type}`);
          return allowed;
        },
        canSuper: () => ability.canSuper(),
      },
    },
  } as unknown as AuthenticationResult;
  return { buildScoped: isBuildScopedKey(authentication, "PRODUCTION"), passed };
}

describe("isBuildScopedKey", () => {
  // Catches: a key without full read or write access to variables treated as unrestricted, or a
  // key with full access restricted.
  it.each([
    [["write:buildEnvVars"], true],
    [["read:buildEnvVars", "write:buildEnvVars"], true],
    [["read:envvars", "write:buildEnvVars"], true],
    [["read:buildEnvVars", "write:envvars"], true],
    [["read:envvars", "write:envvars", "read:buildEnvVars", "write:buildEnvVars"], false],
    [["read:envvars", "write:envvars"], false],
    [["write:envvars"], false],
    [["admin"], false],
  ])("classes %j as build-scoped: %s", (scopes, expected) => {
    expect(keyWith(scopes).buildScoped).toBe(expected);
  });

  // Catches: probing build scopes on a key with full access, which records them as used and keeps
  // the Build env vars row in the key's narrowing suggestion.
  it("checks only the full scopes for a key with full access", () => {
    expect(keyWith(["admin"]).passed).toEqual(["write:envvars", "read:envvars"]);
    expect(keyWith(["read:envvars", "write:envvars"]).passed).toEqual([
      "write:envvars",
      "read:envvars",
    ]);
  });
});
