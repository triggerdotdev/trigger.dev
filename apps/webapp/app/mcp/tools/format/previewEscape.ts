const INVISIBLE = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}\u2800]|(?! )\p{Zs}/gu;

export const escapeCodePoint = (c: string) => {
  const code = c.codePointAt(0)!;
  return code > 0xffff ? `\\u{${code.toString(16)}}` : `\\u${code.toString(16).padStart(4, "0")}`;
};

/** Escapes characters an approver cannot see, except ordinary spaces and those in `keep`. */
export const escapeInvisible = (text: string, keep = "") =>
  text.replace(INVISIBLE, (c) => (keep.includes(c) ? c : escapeCodePoint(c)));

/** For a name shown on its own: also doubles every backslash, so typed text never reads as an escape. */
export const escapeName = (text: string) => escapeInvisible(text.replaceAll("\\", "\\\\"));
