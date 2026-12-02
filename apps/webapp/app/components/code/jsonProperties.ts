/** Search param for the Properties view. Pages that embed the span inspector skip their loader on it. */
export const PROPERTIES_VIEW_PARAM = "properties";

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/** A value in the tree. `fromString` marks JSON that was stored as a string and unpacked. */
export type JsonNode =
  | { kind: "primitive"; value: null | boolean | number | string }
  | { kind: "array"; items: JsonNode[]; fromString: boolean }
  | { kind: "object"; entries: [string, JsonNode][]; fromString: boolean };

/** True when parsing rounded an integer, e.g. a 64-bit ID. Pretty must not show a changed value. */
function hasUnsafeInteger(value: JsonValue): boolean {
  if (typeof value === "number") return Number.isInteger(value) && !Number.isSafeInteger(value);
  if (Array.isArray(value)) return value.some(hasUnsafeInteger);
  if (value !== null && typeof value === "object")
    return Object.values(value).some(hasUnsafeInteger);
  return false;
}

function tryParseJsonString(value: string): JsonValue | undefined {
  const trimmed = value.trim();
  const first = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  if (!((first === "{" && last === "}") || (first === "[" && last === "]"))) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== "object" || parsed === null) return undefined;
    return hasUnsafeInteger(parsed as JsonValue) ? undefined : (parsed as JsonValue);
  } catch {
    return undefined;
  }
}

const MAX_UNPACK_DEPTH = 10;

function toNode(value: JsonValue, fromString = false, unpackDepth = 0): JsonNode {
  if (Array.isArray(value)) {
    return {
      kind: "array",
      items: value.map((item) => toNode(item, false, unpackDepth)),
      fromString,
    };
  }
  if (value !== null && typeof value === "object") {
    return {
      kind: "object",
      entries: Object.entries(value).map(([key, item]) => [key, toNode(item, false, unpackDepth)]),
      fromString,
    };
  }
  if (typeof value === "string" && unpackDepth < MAX_UNPACK_DEPTH) {
    const parsed = tryParseJsonString(value);
    if (parsed !== undefined) return toNode(parsed, true, unpackDepth + 1);
  }
  return { kind: "primitive", value };
}

/** Parses span properties into a tree, unpacking strings that hold JSON. */
export function parseTree(code: string): JsonNode | undefined {
  try {
    const parsed: unknown = JSON.parse(code);
    if (typeof parsed !== "object" || parsed === null) return undefined;
    return toNode(parsed as JsonValue);
  } catch {
    return undefined;
  }
}

/** True when pretty view shows more than raw view: at least one string holds JSON. */
export function hasUnpackedString(node: JsonNode): boolean {
  if (node.kind === "primitive") return false;
  if (node.fromString) return true;
  const children = node.kind === "array" ? node.items : node.entries.map(([, child]) => child);
  return children.some(hasUnpackedString);
}
