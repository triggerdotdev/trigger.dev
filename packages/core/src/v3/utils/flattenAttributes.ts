import type { Attributes } from "@opentelemetry/api";

export const NULL_SENTINEL = "$@null((";
export const CIRCULAR_REFERENCE_SENTINEL = "$@circular((";

const DEFAULT_MAX_DEPTH = 128;

// A shared object is flattened under every key it appears under, so a deeply shared graph
// expands exponentially. Bound the repeat expansions; a first visit is never counted, so an
// ordinary payload with many objects in it is not truncated.
const DEFAULT_MAX_REPEATED_VISITS = 1_000;

// This property name would let a crafted key walk into Object.prototype during
// reconstruction and pollute the shared process.
const PROTOTYPE_POLLUTION_KEY = "__proto__";

const MAX_ARRAY_HOLES = 1024;

export function flattenAttributes(
  obj: unknown,
  prefix?: string,
  maxAttributeCount?: number,
  maxDepth: number = DEFAULT_MAX_DEPTH
): Attributes {
  const flattener = new AttributeFlattener(maxAttributeCount, maxDepth);
  flattener.doFlatten(obj, prefix, 0);
  return flattener.attributes;
}

class AttributeFlattener {
  // Only the objects on the current branch. Two properties can reference the same object
  // without being a cycle, so only an ancestor means we have looped back on ourselves.
  private ancestors: WeakSet<object> = new WeakSet();
  private expanded: WeakSet<object> = new WeakSet();
  private repeatedVisits = 0;
  private attributeCounter: number = 0;
  private result: Attributes = {};

  constructor(
    private maxAttributeCount?: number,
    private maxDepth: number = DEFAULT_MAX_DEPTH
  ) {}

  get attributes(): Attributes {
    return this.result;
  }

  private canAddMoreAttributes(): boolean {
    return this.maxAttributeCount === undefined || this.attributeCounter < this.maxAttributeCount;
  }

  private addAttribute(key: string, value: any): boolean {
    if (!this.canAddMoreAttributes()) {
      return false;
    }
    this.result[key] = value;
    this.attributeCounter++;
    return true;
  }

  doFlatten(obj: unknown, prefix?: string, depth: number = 0) {
    if (!this.canAddMoreAttributes()) {
      return;
    }

    // Check depth limit to prevent stack overflow
    if (depth > this.maxDepth) {
      return;
    }

    // Check if obj is null or undefined
    if (obj === undefined) {
      return;
    }

    if (obj === null) {
      this.addAttribute(prefix || "", NULL_SENTINEL);
      return;
    }

    if (typeof obj === "string") {
      this.addAttribute(prefix || "", obj);
      return;
    }

    if (typeof obj === "number") {
      this.addAttribute(prefix || "", obj);
      return;
    }

    if (typeof obj === "boolean") {
      this.addAttribute(prefix || "", obj);
      return;
    }

    if (obj instanceof Date) {
      this.addAttribute(prefix || "", obj.toISOString());
      return;
    }

    // Handle Error objects
    if (obj instanceof Error) {
      this.addAttribute(`${prefix || "error"}.name`, obj.name);
      this.addAttribute(`${prefix || "error"}.message`, obj.message);
      if (obj.stack) {
        this.addAttribute(`${prefix || "error"}.stack`, obj.stack);
      }
      return;
    }

    // Handle functions
    if (typeof obj === "function") {
      const funcName = obj.name || "anonymous";
      this.addAttribute(prefix || "", `[Function: ${funcName}]`);
      return;
    }

    // Handle Set objects
    if (obj instanceof Set) {
      let index = 0;
      for (const item of obj) {
        if (!this.canAddMoreAttributes()) break;
        this.#processValue(item, `${prefix || "set"}.[${index}]`, depth);
        index++;
      }
      return;
    }

    // Handle Map objects
    if (obj instanceof Map) {
      for (const [key, value] of obj) {
        if (!this.canAddMoreAttributes()) break;
        // Use the key directly if it's a string, otherwise convert it
        const keyStr = typeof key === "string" ? key : String(key);
        this.#processValue(value, `${prefix || "map"}.${keyStr}`, depth);
      }
      return;
    }

    // Handle File objects
    if (typeof File !== "undefined" && obj instanceof File) {
      this.addAttribute(`${prefix || "file"}.name`, obj.name);
      this.addAttribute(`${prefix || "file"}.size`, obj.size);
      this.addAttribute(`${prefix || "file"}.type`, obj.type);
      this.addAttribute(`${prefix || "file"}.lastModified`, obj.lastModified);
      return;
    }

    // Handle ReadableStream objects
    if (typeof ReadableStream !== "undefined" && obj instanceof ReadableStream) {
      this.addAttribute(`${prefix || "stream"}.type`, "ReadableStream");
      this.addAttribute(`${prefix || "stream"}.locked`, obj.locked);
      return;
    }

    // Handle WritableStream objects
    if (typeof WritableStream !== "undefined" && obj instanceof WritableStream) {
      this.addAttribute(`${prefix || "stream"}.type`, "WritableStream");
      this.addAttribute(`${prefix || "stream"}.locked`, obj.locked);
      return;
    }

    // Handle Promise objects
    if (obj instanceof Promise) {
      this.addAttribute(prefix || "promise", "[Promise object]");
      // We can't inspect promise state synchronously, so just indicate it's a promise
      return;
    }

    // Handle RegExp objects
    if (obj instanceof RegExp) {
      this.addAttribute(`${prefix || "regexp"}.source`, obj.source);
      this.addAttribute(`${prefix || "regexp"}.flags`, obj.flags);
      return;
    }

    // Handle URL objects
    if (typeof URL !== "undefined" && obj instanceof URL) {
      this.addAttribute(`${prefix || "url"}.href`, obj.href);
      this.addAttribute(`${prefix || "url"}.protocol`, obj.protocol);
      this.addAttribute(`${prefix || "url"}.host`, obj.host);
      this.addAttribute(`${prefix || "url"}.pathname`, obj.pathname);
      return;
    }

    // Handle ArrayBuffer and TypedArrays
    if (obj instanceof ArrayBuffer) {
      this.addAttribute(`${prefix || "arraybuffer"}.byteLength`, obj.byteLength);
      return;
    }

    // Handle TypedArrays (Uint8Array, Int32Array, etc.)
    if (ArrayBuffer.isView(obj)) {
      const typedArray = obj as any;
      this.addAttribute(`${prefix || "typedarray"}.constructor`, typedArray.constructor.name);
      this.addAttribute(`${prefix || "typedarray"}.length`, typedArray.length);
      this.addAttribute(`${prefix || "typedarray"}.byteLength`, typedArray.byteLength);
      this.addAttribute(`${prefix || "typedarray"}.byteOffset`, typedArray.byteOffset);
      return;
    }

    // Check for circular reference
    if (obj !== null && typeof obj === "object" && this.ancestors.has(obj)) {
      this.addAttribute(prefix || "", CIRCULAR_REFERENCE_SENTINEL);
      return;
    }

    if (obj !== null && typeof obj === "object") {
      if (this.expanded.has(obj)) {
        if (this.repeatedVisits++ >= DEFAULT_MAX_REPEATED_VISITS) {
          return;
        }
      } else {
        this.expanded.add(obj);
      }
    }

    // Track this object for the branch we are about to walk
    if (obj !== null && typeof obj === "object") {
      this.ancestors.add(obj);
    }

    for (const [key, value] of Object.entries(obj)) {
      if (!this.canAddMoreAttributes()) {
        break;
      }

      const newPrefix = `${prefix ? `${prefix}.` : ""}${Array.isArray(obj) ? `[${key}]` : key}`;

      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
          if (!this.canAddMoreAttributes()) {
            break;
          }
          this.#processValue(value[i], `${newPrefix}.[${i}]`, depth);
        }
      } else {
        this.#processValue(value, newPrefix, depth);
      }
    }

    // Leaving the branch: a sibling may still reference this same object
    if (obj !== null && typeof obj === "object") {
      this.ancestors.delete(obj);
    }
  }

  #processValue(value: unknown, prefix: string, depth: number) {
    if (!this.canAddMoreAttributes()) {
      return;
    }

    if (value === undefined) {
      return;
    }

    // Handle primitive values directly
    if (value === null) {
      this.addAttribute(prefix, NULL_SENTINEL);
      return;
    }

    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      this.addAttribute(prefix, value);
      return;
    }

    // Handle non-primitive values by recursing (increment depth)
    if (typeof value === "object" || typeof value === "function") {
      this.doFlatten(value as any, prefix, depth + 1);
    } else {
      // Convert other types to strings (bigint, symbol, etc.)
      this.addAttribute(prefix, String(value));
    }
  }
}
export function unflattenAttributes(
  obj: Attributes,
  filteredKeys?: string[],
  maxDepth: number = DEFAULT_MAX_DEPTH
): Record<string, unknown> | string | number | boolean | null | undefined {
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) {
    return obj;
  }

  if (
    typeof obj === "object" &&
    obj !== null &&
    Object.keys(obj).length === 1 &&
    Object.keys(obj)[0] === ""
  ) {
    return rehydrateNull(obj[""]) as any;
  }

  if (Object.keys(obj).length === 0) {
    return;
  }

  const result: Record<string, unknown> = {};
  let everyTopLevelKeyIsArrayIndex = true;
  const entries: { segments: string[]; parsed: ParsedSegment[]; value: unknown }[] = [];

  for (const [key, value] of Object.entries(obj)) {
    if (filteredKeys?.includes(key)) {
      continue;
    }

    const segments = key.split(".");
    const parsed = segments.map(parseSegment);

    // Skip keys that exceed max depth to prevent memory exhaustion
    if (parsed.length > maxDepth) {
      continue;
    }

    // Skip any key whose path could walk into Object.prototype.
    if (parsed.some((segment) => segment.key === PROTOTYPE_POLLUTION_KEY)) {
      continue;
    }

    entries.push({ segments, parsed, value });
  }

  const maxArrayIndex = Object.keys(obj).length + MAX_ARRAY_HOLES;
  const oversizedArrayPaths = new Set<string>();
  for (const { segments, parsed } of entries) {
    parsed.forEach((segment, i) => {
      if (segment.index !== undefined && segment.index > maxArrayIndex) {
        oversizedArrayPaths.add(segments.slice(0, i).join("."));
      }
    });
  }

  for (const { segments, parsed, value } of entries) {
    const parts = parsed.map((segment, i) =>
      segment.index !== undefined &&
      !(oversizedArrayPaths.size > 0 && oversizedArrayPaths.has(segments.slice(0, i).join(".")))
        ? segment.index
        : segment.key
    );

    if (typeof parts[0] !== "number") {
      everyTopLevelKeyIsArrayIndex = false;
    }

    let current: any = result;
    for (let i = 0; i < parts.length - 1; i++) {
      const part = parts[i];
      const nextPart = parts[i + 1];

      if (!part && part !== 0) {
        continue;
      }

      if (typeof nextPart === "number") {
        if (!Array.isArray(current[part])) {
          current[part] = [];
        }
      } else if (
        current[part] === null ||
        typeof current[part] !== "object" ||
        Array.isArray(current[part])
      ) {
        // Last-write-wins when a prior key wrote a primitive, null, or array
        // at this slot — keeps unflatten total for conflicting OTLP inputs.
        current[part] = {};
      }

      current = current[part];
    }

    const lastPart = parts[parts.length - 1];

    if (lastPart !== undefined) {
      current[lastPart] = rehydrateNull(rehydrateCircular(value));
    }
  }

  // Convert the result to an array if all top-level keys are numeric indices.
  // Guard against an empty result (e.g. every key was skipped as unsafe), which
  // would otherwise produce Array(-Infinity) and throw.
  if (
    everyTopLevelKeyIsArrayIndex &&
    Object.keys(result).length > 0 &&
    Object.keys(result).every((k) => /^\d+$/.test(k))
  ) {
    const maxIndex = Math.max(...Object.keys(result).map((k) => parseInt(k)));
    const arrayResult = Array(maxIndex + 1);
    for (const key in result) {
      if (!Object.hasOwn(result, key)) continue;
      arrayResult[parseInt(key)] = result[key];
    }
    return arrayResult as any;
  }

  return result;
}

type ParsedSegment = { key: string; index?: number };

function parseSegment(segment: string): ParsedSegment {
  const match = segment.match(/^\[(\d+)\]$/);
  if (match && match[1]) {
    return { key: match[1], index: parseInt(match[1]) };
  }
  if (segment.startsWith("[") && segment.endsWith("]")) {
    return { key: segment.slice(1, -1) };
  }
  return { key: segment };
}

function rehydrateCircular(value: any): any {
  if (value === CIRCULAR_REFERENCE_SENTINEL) {
    return "[Circular Reference]";
  }
  return value;
}

export function primitiveValueOrflattenedAttributes(
  obj: Record<string, unknown> | Array<unknown> | string | boolean | number | undefined,
  prefix: string | undefined
): Attributes | string | number | boolean | undefined {
  if (
    typeof obj === "string" ||
    typeof obj === "number" ||
    typeof obj === "boolean" ||
    obj === null ||
    obj === undefined
  ) {
    return obj;
  }

  const attributes = flattenAttributes(obj, prefix);

  if (
    prefix !== undefined &&
    typeof attributes[prefix] !== "undefined" &&
    attributes[prefix] !== null
  ) {
    return attributes[prefix] as unknown as Attributes;
  }

  return attributes;
}

function rehydrateNull(value: any): any {
  if (value === NULL_SENTINEL) {
    return null;
  }

  return value;
}
