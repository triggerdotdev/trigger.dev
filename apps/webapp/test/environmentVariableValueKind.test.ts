import { describe, expect, it } from "vitest";
import { selectValueKind } from "~/v3/environmentVariables/valueKind";

describe("environment variable override visibility", () => {
  it.each(["readable", "secret"] as const)(
    "preserves an untouched %s selection after visiting Proxy",
    (visibility) => {
      const initial = { visibility, vault: false, secretTouched: false };
      const proxy = selectValueKind(initial, "proxy");
      expect(selectValueKind(proxy, visibility)).toEqual(initial);
      expect(
        selectValueKind(proxy, visibility === "secret" ? "readable" : "secret").secretTouched
      ).toBe(true);
    }
  );
});
