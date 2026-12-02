import { randomBytes } from "node:crypto";

// Terminal escapes, bidi overrides, invisible and tag characters; tab and newlines stay.
const HIDDEN_CONTROLS =
  // oxlint-disable-next-line no-misleading-character-class -- Selectors are kept only after a base, below.
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u2029\u202a-\u202e\u2060-\u2064\u2066-\u2069\u206a-\u206f\ufe00-\ufe0f\ufeff\ufff9-\ufffb\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/gu;

// One four-digit escape per UTF-16 unit, so escaped JSON still parses.
const unitEscapes = (c: string) =>
  c
    .split("")
    .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
    .join("");

const isSelector = (c: string) => {
  const code = c.codePointAt(0) ?? 0;
  return (code >= 0xfe00 && code <= 0xfe0f) || (code >= 0xe0100 && code <= 0xe01ef);
};

const codePointBefore = (text: string, at: number) => {
  const low = text.charCodeAt(at - 1);
  return low >= 0xdc00 && low <= 0xdfff && at >= 2
    ? text.slice(at - 2, at)
    : text.slice(at - 1, at);
};

// Text or emoji presentation of one emoji; a digit, # or * shows it only in a keycap.
function keepsSelector(c: string, at: number, text: string): boolean {
  if (c !== "\ufe0e" && c !== "\ufe0f") return false;
  const base = codePointBefore(text, at);
  if (!/^\p{Emoji}$/u.test(base)) return false;
  const next = String.fromCodePoint(text.codePointAt(at + 1) ?? 0);
  return /^[0-9#*]$/.test(base) ? next === "\u20e3" : !isSelector(next);
}

/** Escapes hidden characters and look-alike closing tags; fencing the result changes nothing more. */
export function escapeUntrusted(text: string): string {
  return text
    .replace(HIDDEN_CONTROLS, (c, at: number, whole: string) =>
      keepsSelector(c, at, whole) ? c : unitEscapes(c)
    )
    .replace(/<(\s*)\/(\s*)(untrusted-data)/gi, "<$1\\/$2$3");
}

export function fenceUntrusted(text: string, source: string): string {
  const boundary = randomBytes(12).toString("hex");
  const safeSource = source.replace(/[^a-zA-Z0-9_.-]/g, "_");
  return `<untrusted-data source="${safeSource}" boundary="${boundary}">${escapeUntrusted(text)}</untrusted-data boundary="${boundary}">`;
}
