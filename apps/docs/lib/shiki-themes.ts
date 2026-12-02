import type { ThemeRegistration } from "shiki";
import dark from "./themes/trigger-dark.json" with { type: "json" };
import light from "./themes/trigger-light.json" with { type: "json" };

// Code colors from the Trigger.dark and Trigger.light VS Code themes
// (github.com/triggerdotdev/trigger.dark, github.com/triggerdotdev/trigger.light), keeping only
// what highlighting reads. To update, copy the token colors over from those repos.
export const triggerDark = readable({ ...dark, type: "dark" });
export const triggerLight = readable({ ...light, type: "light" });

function luminance(hex: string) {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

/** WCAG contrast ratio of two #RRGGBB colors. */
export function contrast(a: string, b: string) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

/** The theme with each color below 4.5:1 on its background mixed toward black (light) or white (dark) until it passes. */
function readable(theme: ThemeRegistration): ThemeRegistration {
  const bg = theme.colors!["editor.background"]!;
  const target = theme.type === "dark" ? 255 : 0;
  const fix = (color: string | undefined) => {
    if (!color || !/^#[0-9a-f]{6}$/i.test(color)) return color;
    for (let t = 0; t <= 100; t++) {
      const c = `#${[1, 3, 5]
        .map((i) => parseInt(color.slice(i, i + 2), 16))
        .map((v) => Math.round(v + ((target - v) * t) / 100))
        .map((v) => v.toString(16).padStart(2, "0"))
        .join("")
        .toUpperCase()}`;
      if (contrast(c, bg) >= 4.5) return t === 0 ? color : c;
    }
    return color;
  };
  return {
    ...theme,
    colors: { ...theme.colors, "editor.foreground": fix(theme.colors!["editor.foreground"])! },
    tokenColors: theme.tokenColors!.map((r) => ({
      ...r,
      settings: { ...r.settings, foreground: fix(r.settings.foreground) },
    })),
  };
}

// Highlighted tokens carry classes instead of an inline style (lib/rehype-code-weight.ts): one
// class per theme color, setting the CSS variable shiki would put in the style attribute.
const colorsOf = (t: ThemeRegistration) => [
  ...new Set(
    [t.colors?.["editor.foreground"], ...(t.tokenColors ?? []).map((r) => r.settings.foreground)]
      .filter((c): c is string => !!c)
      .map((c) => c.toUpperCase())
  ),
];

const classes = (prefix: string, variable: string, t: ThemeRegistration) =>
  new Map(colorsOf(t).map((c, i) => [`${variable}:${c}`, `${prefix}${i}`]));

/** `--shiki-light:#COLOR` or `--shiki-dark:#COLOR` to its class. */
export const tokenClasses = new Map([
  ...classes("skl", "--shiki-light", triggerLight),
  ...classes("skd", "--shiki-dark", triggerDark),
]);

export const tokenCss = [...tokenClasses].map(([decl, cls]) => `.${cls}{${decl}}`).join("\n");
