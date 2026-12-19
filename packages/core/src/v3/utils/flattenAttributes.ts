import type { Attributes } from "@opentelemetry/api";

export const NULL_SENTINEL = "$@null((";
export const CIRCULAR_REFERENCE_SENTINEL = "$@circular((";

const DEFAULT_MAX_DEPTH = 128;

// This property name would let a crafted key walk into Object.prototype during
// reconstruction and pollute the shared process.
const PROTOTYPE_POLLUTION_KEY = "__proto__";

const MAX_ARRAY_HOLES = 1024;

// Shared (non-circular) objects are flattened under every prefix, so a graph
// that aliases the same empty branch many times could otherwise be walked
// exponentially many times without emitting a single attribute. Bound the
// number of re-expansions of already-seen objects independently of the
// attribute budget; first visits are linear in the input size and are not
// counted, so many distinct empty objects cannot hide later fields. The
// budget is enforced when a re-expansion is entered, not by abandoning
// container loops, so exhausting it cannot drop later primitive siblings.
const MAX_TRAVERSAL_VISITS = 100_000;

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
  // Objects on the current ancestor chain. An object reached again through a
  // sibling branch is shared, not circular, so it is removed once its branch
  // has been flattened.
  private ancestors: WeakSet<object> = new WeakSet();
  // Every object actually expanded so far; reaching one again is a
  // re-expansion.
  private seen: WeakSet<object> = new WeakSet();
  // Objects only reached beyond the depth limit so far. A depth-rejected
  // visit is not an expansion, so it must not make the object's first real
  // (shallower) expansion count as a re-expansion; repeated depth-rejected
  // visits still count, so aliasing a container full of depth-rejected
  // objects stays bounded.
  private depthRejected: WeakSet<object> = new WeakSet();
  // Entry count of each container as first expanded. Re-expanding a
  // container redoes per-entry work (including entries that emit nothing,
  // such as undefined values), so a re-expansion is charged its entry
  // count, looked up here in O(1) instead of recounting the entries.
  private entryCounts: WeakMap<object, number> = new WeakMap();
  // Arrays whose bounded numeric probe turned out to be mostly holes (it
  // either fell back to key enumeration or walked the whole array to find
  // far fewer populated indices than slots probed). Re-expanding one goes
  // straight to key enumeration, charged by key count, instead of
  // replaying — or being charged for — the hole probes.
  private sparseArrays: WeakSet<object> = new WeakSet();
  private attributeCounter: number = 0;
  private traversalCounter: number = 0;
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

  private traversalLimit(): number {
    return this.maxAttributeCount === undefined
      ? MAX_TRAVERSAL_VISITS
      : Math.min(MAX_TRAVERSAL_VISITS, Math.max(1024, this.maxAttributeCount * 16));
  }

  // Charge a re-expansion of an already-seen object against the traversal
  // budget. The charge is the container's entry count (at least 1), so
  // repeatedly aliasing a container full of undefined-valued entries is
  // bounded by the same budget as aliasing empty objects. Returns false
  // when the budget cannot cover the re-expansion, in which case the
  // caller skips it and continues with later siblings.
  private chargeReexpansion(obj: object): boolean {
    const cached = this.entryCounts.get(obj);
    const cost = Math.max(
      1,
      cached ?? (obj instanceof Map || obj instanceof Set ? obj.size : 1)
    );
    if (this.traversalCounter + cost > this.traversalLimit()) {
      return false;
    }
    this.traversalCounter += cost;
    return true;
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
    // Check depth limit to prevent stack overflow. Depth-rejected visits
    // are tracked separately from expansions (see depthRejected above).
    if (depth > this.maxDepth) {
      if (obj !== null && (typeof obj === "object" || typeof obj === "function")) {
        if (this.seen.has(obj) || this.depthRejected.has(obj)) {
          if (!this.chargeReexpansion(obj)) {
            return;
          }
        } else {
          this.depthRejected.add(obj);
        }
      }
      return;
    }

    // A true ancestor cycle is reported at the reference even when the
    // traversal budget is already exhausted, so check it before charging
    // (or rejecting) the re-expansion.
    if (
      obj !== null &&
      (typeof obj === "object" || typeof obj === "function") &&
      this.ancestors.has(obj)
    ) {
      this.addAttribute(prefix || "", CIRCULAR_REFERENCE_SENTINEL);
      return;
    }

    if (obj !== null && (typeof obj === "object" || typeof obj === "function")) {
      if (this.seen.has(obj)) {
        if (!this.chargeReexpansion(obj)) {
          return;
        }
      } else {
        this.seen.add(obj);
      }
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
      if (this.ancestors.has(obj)) {
        this.addAttribute(prefix || "", CIRCULAR_REFERENCE_SENTINEL);
        return;
      }
      this.ancestors.add(obj);
      try {
        let index = 0;
        for (const item of obj) {
          if (!this.canAddMoreAttributes()) break;
          this.#processValue(item, `${prefix || "set"}.[${index}]`, depth);
          index++;
        }
      } finally {
        this.ancestors.delete(obj);
      }
      return;
    }

    // Handle Map objects
    if (obj instanceof Map) {
      if (this.ancestors.has(obj)) {
        this.addAttribute(prefix || "", CIRCULAR_REFERENCE_SENTINEL);
        return;
      }
      this.ancestors.add(obj);
      try {
        for (const [key, value] of obj) {
          if (!this.canAddMoreAttributes()) break;
          // Use the key directly if it's a string, otherwise convert it
          const keyStr = typeof key === "string" ? key : String(key);
          this.#processValue(value, `${prefix || "map"}.${keyStr}`, depth);
        }
      } finally {
        this.ancestors.delete(obj);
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

    if (typeof obj !== "object") {
      // bigint / symbol values have no enumerable entries to flatten.
      return;
    }

    // Check for circular reference: only an object that is its own ancestor
    // is circular. The same object referenced from two sibling branches is
    // shared and must be flattened under both prefixes.
    if (this.ancestors.has(obj)) {
      this.addAttribute(prefix || "", CIRCULAR_REFERENCE_SENTINEL);
      return;
    }

    this.ancestors.add(obj);
    try {
      this.#flattenEntries(obj, prefix, depth);
    } finally {
      this.ancestors.delete(obj);
    }
  }

  #flattenEntries(obj: object, prefix: string | undefined, depth: number) {
    const entries = Object.entries(obj);
    this.entryCounts.set(obj, entries.length);
    for (const [key, value] of entries) {
      if (!this.canAddMoreAttributes()) {
        break;
      }

      const newPrefix = `${prefix ? `${prefix}.` : ""}${Array.isArray(obj) ? `[${key}]` : key}`;

      if (Array.isArray(value)) {
        // An array that contains itself is circular at this reference;
        // report it here instead of expanding one extra level. The array
        // stays on the ancestor chain while its elements are processed,
        // and is removed afterwards so a shared sibling array still
        // expands under both prefixes.
        if (this.ancestors.has(value)) {
          this.addAttribute(newPrefix, CIRCULAR_REFERENCE_SENTINEL);
          continue;
        }
        // Arrays are iterated inline rather than through doFlatten, so apply
        // the same re-expansion accounting here, charged by populated-entry
        // count: once the budget cannot cover re-scanning an already-seen
        // array, skip it and continue, so later primitive siblings are
        // still reached.
        if (depth + 1 > this.maxDepth) {
          if (this.seen.has(value) || this.depthRejected.has(value)) {
            if (!this.chargeReexpansion(value)) {
              continue;
            }
          } else {
            this.depthRejected.add(value);
          }
        } else if (this.seen.has(value)) {
          if (!this.chargeReexpansion(value)) {
            continue;
          }
        } else {
          this.seen.add(value);
        }
        this.ancestors.add(value);
        try {
          this.#flattenArray(value, newPrefix, depth);
        } finally {
          this.ancestors.delete(value);
        }
      } else {
        this.#processValue(value, newPrefix, depth);
      }
    }
  }

  // Flatten an inline (nested) array. Two scans are possible, and each is
  // charged to entryCounts by the number of keys it actually scans, so a
  // re-expansion is bounded by the same traversal budget:
  //
  // - When an attribute cap is set and the array is longer than the
  //   remaining budget, walk indices numerically first, bounded to the
  //   remaining budget plus a margin for holes/undefined values. A dense
  //   array fills the cap near the front and stops there instead of
  //   materializing every key only to discard almost all of them. The
  //   numeric walk also reads own non-enumerable (and inherited) indices,
  //   as the original index loop did.
  // - If that bounded walk does not fill the cap (sparse array, or a long
  //   run of holes/undefined at the front), enumerate the populated
  //   indices of the unvisited suffix via Reflect.ownKeys, which includes
  //   own non-enumerable indices without scanning holes. The charge is
  //   the full ownKeys count: named (non-index) properties are scanned by
  //   the enumeration too, so aliasing an array carrying many of them is
  //   bounded instead of costing one unit per re-scan.
  #flattenArray(value: unknown[], prefix: string, depth: number) {
    const remaining =
      this.maxAttributeCount === undefined
        ? Number.POSITIVE_INFINITY
        : this.maxAttributeCount - this.attributeCounter;
    let scanned = 0;
    if (
      Number.isFinite(remaining) &&
      value.length > remaining &&
      !this.sparseArrays.has(value)
    ) {
      const scanLimit = Math.min(value.length, remaining + MAX_ARRAY_HOLES);
      while (scanned < scanLimit && this.canAddMoreAttributes()) {
        if (scanned in value) {
          this.#processValue(value[scanned], `${prefix}.[${scanned}]`, depth);
        }
        scanned++;
      }
      if (!this.canAddMoreAttributes()) {
        // The cap is full: a re-expansion can scan no more than this,
        // since the remaining budget only shrinks.
        this.entryCounts.set(value, scanned);
        return;
      }
      if (scanned >= value.length) {
        // The probe walked the whole array without filling the cap. If
        // key enumeration would have been cheaper, the array is mostly
        // holes: remember that, and charge re-expansions by key count
        // instead of by the slots probed, so aliasing it does not drop
        // later copies of its few populated fields.
        const keys = Reflect.ownKeys(value);
        if (keys.length < scanned) {
          this.sparseArrays.add(value);
          this.entryCounts.set(value, keys.length);
        } else {
          this.entryCounts.set(value, scanned);
        }
        return;
      }
      // The probe hit its bound without filling the cap, so it fell back
      // to enumeration below. Remember that: a re-expansion goes straight
      // to enumeration (charged by key count) instead of replaying the
      // uncharged hole probes every time.
      this.sparseArrays.add(value);
    }
    const keys = Reflect.ownKeys(value);
    this.entryCounts.set(value, keys.length);
    for (const key of keys) {
      if (!this.canAddMoreAttributes()) {
        break;
      }
      if (
        typeof key !== "string" ||
        !/^(0|[1-9]\d*)$/.test(key) ||
        Number(key) < scanned ||
        Number(key) >= value.length
      ) {
        continue;
      }
      this.#processValue(value[Number(key)], `${prefix}.[${key}]`, depth);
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
