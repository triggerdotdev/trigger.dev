import { assert, describe, it } from "vitest";
import { contrast, triggerDark, triggerLight } from "./shiki-themes.ts";

// Catches: a theme color, from the theme repos or a later re-copy, below the WCAG AA minimum on
// the code block background.
describe("docs code themes", () => {
  for (const theme of [triggerLight, triggerDark]) {
    it(`${theme.name} colors reach 4.5:1 on its background`, () => {
      const bg = theme.colors!["editor.background"]!;
      const colors = [
        theme.colors!["editor.foreground"]!,
        ...theme.tokenColors!.flatMap((r) => r.settings.foreground ?? []),
      ];
      for (const c of colors) {
        // contrast() reads opaque #RRGGBB; an alpha or short color would be misread.
        assert.match(c, /^#[0-9a-f]{6}$/i);
        assert.isAtLeast(contrast(c, bg), 4.5, c);
      }
    });
  }
});
