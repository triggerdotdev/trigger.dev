// Nested JSON values for the trigger `context` depth tests. Each array or object is one level.

/** `depth` nested arrays around `leaf`; with a primitive leaf the walker counts `depth`. */
export function nestedArrays(depth: number, leaf: unknown = 0): unknown {
  let value = leaf;
  for (let i = 0; i < depth; i++) value = [value];
  return value;
}

/** `depth` nested objects; the innermost is `{}`, so the walker counts `depth`. */
export function nestedObjects(depth: number): unknown {
  let value: Record<string, unknown> = {};
  for (let i = 1; i < depth; i++) value = { a: value };
  return value;
}

/** Alternating objects and arrays, `depth` levels, ending in a string. */
export function nestedMixed(depth: number): unknown {
  let value: unknown = "leaf";
  for (let i = 0; i < depth; i++) value = i % 2 === 0 ? [1, value] : { k: value, n: null };
  return value;
}
