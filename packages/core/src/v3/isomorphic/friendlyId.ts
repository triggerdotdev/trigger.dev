import { customAlphabet } from "nanoid";
import cuid from "@bugsnag/cuid";
import {
  webhookDeliveryRetentionClass,
  webhookDeliveryRetentionClassByCode,
} from "./webhookDeliveryRetention.js";

const idGenerator = customAlphabet("123456789abcdefghijkmnopqrstuvwxyz", 21);

export function generateFriendlyId(prefix: string, size?: number) {
  return `${prefix}_${idGenerator(size)}`;
}

// Run-ops v1 id: `<24-char base32hex core><region char><version char>` — 26 chars.
// Core = 6-byte big-endian unix ms timestamp + 9 bytes CSPRNG. Invariants:
//  - alphabet is lowercase [a-z0-9] (base32hex is [0-9a-v]): DNS-1123 safe for
//    k8s pod names, and byte order == lexicographic order, so ids sort in mint
//    order at ms resolution;
//  - the id NEVER contains "-" — that delimiter belongs to pod-name suffixes
//    (`runner-<id>-attempt-N`), so the id round-trips through a pod name by
//    cutting at the first hyphen;
//  - the `run_` (friendly) and `runner-` (pod) prefixes are part of the spec:
//    they guarantee the k8s name starts with a letter even though a base32hex
//    core can start with a digit.
const RUN_OPS_ID_ALPHABET = "0123456789abcdefghijklmnopqrstuv"; // base32hex, lowercase (RFC 4648 §7)
export const RUN_OPS_ID_LENGTH = 26;
export const RUN_OPS_ID_REGION_INDEX = 24;
export const RUN_OPS_ID_VERSION_INDEX = 25;
export const RUN_OPS_ID_VERSION = "1";
// Gen-2 id: same 26-char layout, but index 24 carries a routing SHARD KEY rather
// than a region char. MUST stay 26 chars: a 27-char shape could collide with the
// pre-cutover base62 format, which must keep classifying legacy.
export const RUN_OPS_ID_VERSION_2 = "2";
export const RUN_OPS_ID_SHARD_INDEX = RUN_OPS_ID_REGION_INDEX;
const RUN_OPS_ID_CORE_BYTES = 15; // 6 timestamp + 9 random → exactly 24 base32hex chars
const RUN_OPS_ID_CORE_LENGTH = 24;
const RUN_OPS_ID_TIMESTAMP_BYTES = 6;

/** Region char stamped when the region is unknown or unmapped at mint. */
export const DEFAULT_REGION_CHAR = "0";
// The region char is a raw positional char (readable via charAt before any
// decoding), NOT part of the base32hex core — so it may use the full DNS-safe
// lowercase [a-z0-9] range (e.g. "w" for us-west-2, which is outside [0-9a-v]).
const REGION_CHAR_PATTERN = /^[a-z0-9]$/;
// Same slot, same range: the gen-2 shard key is a region char's positional twin.
const SHARD_CHAR_PATTERN = REGION_CHAR_PATTERN;
/** True iff `value` is a single valid gen-2 shard char. The descriptor validator and
 * `resolveShard` share this so a configured key and a decoded key cannot drift. */
export function isValidShardChar(value: string): boolean {
  return SHARD_CHAR_PATTERN.test(value);
}
/** One lowercase [a-z0-9] char per supported region, at RUN_OPS_ID_REGION_INDEX. */
export const REGION_CODES: Readonly<Record<string, string>> = {
  "us-east-1": "e",
  "us-west-2": "w",
  "eu-central-1": "c",
};

export function regionCharForRegion(region: string | undefined): string {
  return (region && REGION_CODES[region]) || DEFAULT_REGION_CHAR;
}

// globalThis.crypto is absent on Node 18.20 (a supported engine) without a flag, so fall back to
// node:crypto's webcrypto, loaded only when the global is missing to stay isomorphic.
type RandomFiller = (array: Uint8Array<ArrayBuffer>) => void;

function resolveGetRandomValues(): RandomFiller {
  const globalCrypto = (globalThis as { crypto?: Crypto }).crypto;
  if (globalCrypto?.getRandomValues) {
    return (array) => globalCrypto.getRandomValues(array);
  }
  const webcrypto = loadNodeWebCrypto();
  if (webcrypto?.getRandomValues) {
    return (array) => webcrypto.getRandomValues(array);
  }
  throw new Error("No Web Crypto getRandomValues implementation available");
}

function loadNodeWebCrypto(): Crypto | undefined {
  try {
    return (typeof require === "function" ? require("node:crypto") : undefined)?.webcrypto;
  } catch {
    return undefined;
  }
}

// Resolve the crypto source lazily on first use (memoized), so merely importing this
// widely-used module never throws when crypto is unavailable — only minting an id would.
let cachedGetRandomValues: RandomFiller | undefined;
const getRandomValues: RandomFiller = (array) =>
  (cachedGetRandomValues ??= resolveGetRandomValues())(array);

/** Lowercase base32hex (RFC 4648 §7): 5 bits per char, order-preserving, no padding. */
export function base32hexEncode(bytes: Uint8Array): string {
  let out = "";
  let buf = 0;
  let bits = 0;
  for (const b of bytes) {
    buf = (buf << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += RUN_OPS_ID_ALPHABET[(buf >> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return out;
}

/** Inverse of base32hexEncode. Throws on characters outside the lowercase alphabet. */
export function base32hexDecode(s: string): Uint8Array {
  const out: number[] = [];
  let buf = 0;
  let bits = 0;
  for (const c of s) {
    const v = RUN_OPS_ID_ALPHABET.indexOf(c);
    if (v === -1) {
      throw new Error(`invalid run id char: ${c}`);
    }
    buf = (buf << 5) | v;
    bits += 5;
    if (bits >= 8) {
      out.push((buf >> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Uint8Array.from(out);
}

// Shared by both generations. The buffer MUST be per-call — a hoisted one would
// let concurrent mints overwrite each other's bytes.
function mintRunOpsIdCore(): string {
  const core = new Uint8Array(RUN_OPS_ID_CORE_BYTES);

  let ms = Date.now();
  for (let i = RUN_OPS_ID_TIMESTAMP_BYTES - 1; i >= 0; i--) {
    core[i] = ms % 256;
    ms = Math.floor(ms / 256);
  }
  getRandomValues(core.subarray(RUN_OPS_ID_TIMESTAMP_BYTES));

  return base32hexEncode(core);
}

/**
 * Mint a run-ops v1 id body (26 chars, no prefix): 24-char base32hex core
 * (6-byte ms timestamp + 9 CSPRNG bytes) + region char + version char "1".
 * The trailing version char at RUN_OPS_ID_VERSION_INDEX is the residency
 * discriminator — see runOpsResidency.ts.
 */
export function generateRunOpsId(region?: string): string {
  return `${mintRunOpsIdCore()}${regionCharForRegion(region)}${RUN_OPS_ID_VERSION}`;
}

/**
 * Mint a gen-2 id body (26 chars, no prefix): the same core, then the shard key,
 * then version char "2". Throws on a shard char outside [a-z0-9] — an id that
 * cannot be routed must never be minted.
 */
export function generateRunOpsIdV2(shardChar: string): string {
  if (!SHARD_CHAR_PATTERN.test(shardChar)) {
    throw new Error(`invalid run-ops shard char: ${JSON.stringify(shardChar)}`);
  }

  return `${mintRunOpsIdCore()}${shardChar}${RUN_OPS_ID_VERSION_2}`;
}

export type ParsedRunId =
  | { format: "b32hex"; table: "partitioned"; timestamp: Date; region: string; version: string }
  | { format: "b32hexV2"; table: "partitioned"; timestamp: Date; shard: string; version: string }
  | { format: "legacy"; table: "legacy" };

const LEGACY_RUN_ID: ParsedRunId = { format: "legacy", table: "legacy" };

/**
 * Parse a v1 id body (no prefix). Returns undefined unless the body is exactly
 * 26 chars with version "1" at index 25 and every char inside the base32hex
 * alphabet — anything else (cuid, nanoid, pre-cutover 27-char base62, malformed
 * v1) is a legacy shape.
 */
export function parseRunOpsIdBody(
  body: string
): { timestamp: Date; region: string; version: string } | undefined {
  if (body.length !== RUN_OPS_ID_LENGTH) return undefined;
  if (body[RUN_OPS_ID_VERSION_INDEX] !== RUN_OPS_ID_VERSION) return undefined;
  const region = body[RUN_OPS_ID_REGION_INDEX] ?? "";
  if (!REGION_CHAR_PATTERN.test(region)) return undefined;

  const timestamp = parseRunOpsIdCoreTimestamp(body);
  if (timestamp === undefined) return undefined;

  return { timestamp, region, version: RUN_OPS_ID_VERSION };
}

// Decode the leading 24-char core and recover its embedded ms timestamp.
// Returns undefined (never throws) when the core is outside the base32hex alphabet.
function parseRunOpsIdCoreTimestamp(body: string): Date | undefined {
  let core: Uint8Array;
  try {
    core = base32hexDecode(body.slice(0, RUN_OPS_ID_CORE_LENGTH));
  } catch {
    return undefined;
  }

  let ms = 0;
  for (let i = 0; i < RUN_OPS_ID_TIMESTAMP_BYTES; i++) {
    ms = ms * 256 + (core[i] ?? 0);
  }

  return new Date(ms);
}

/**
 * Parse a gen-2 id body (no prefix): the mirror of {@link parseRunOpsIdBody},
 * requiring version "2" at index 25 and a shard key in [a-z0-9] at index 24.
 * Total: returns undefined for any other string, and never throws.
 */
export function parseRunOpsIdV2Body(
  body: string
): { timestamp: Date; shard: string; version: string } | undefined {
  if (body.length !== RUN_OPS_ID_LENGTH) return undefined;
  if (body[RUN_OPS_ID_VERSION_INDEX] !== RUN_OPS_ID_VERSION_2) return undefined;
  const shard = body[RUN_OPS_ID_SHARD_INDEX] ?? "";
  if (!SHARD_CHAR_PATTERN.test(shard)) return undefined;

  const timestamp = parseRunOpsIdCoreTimestamp(body);
  if (timestamp === undefined) return undefined;

  return { timestamp, shard, version: RUN_OPS_ID_VERSION_2 };
}

/** True if the (prefixless) id body is a well-formed run-ops v1 id. */
export function isRunOpsIdBody(body: string): boolean {
  return parseRunOpsIdBody(body) !== undefined;
}

// Same alphabet base32hexDecode accepts, so this and "the decode would not throw" are one
// predicate. Decoding a timestamp to discard it costs ~30x more on the router's hot path.
const RUN_OPS_ID_CORE_PATTERN = /^[0-9a-v]{24}$/;

export function isRunOpsIdBodyShape(body: string): boolean {
  return (
    body.length === RUN_OPS_ID_LENGTH &&
    body[RUN_OPS_ID_VERSION_INDEX] === RUN_OPS_ID_VERSION &&
    REGION_CHAR_PATTERN.test(body[RUN_OPS_ID_REGION_INDEX] ?? "") &&
    RUN_OPS_ID_CORE_PATTERN.test(body.slice(0, RUN_OPS_ID_CORE_LENGTH))
  );
}

export function runOpsIdV2ShardShape(body: string): string | undefined {
  if (body.length !== RUN_OPS_ID_LENGTH) return undefined;
  if (body[RUN_OPS_ID_VERSION_INDEX] !== RUN_OPS_ID_VERSION_2) return undefined;
  const shard = body[RUN_OPS_ID_SHARD_INDEX] ?? "";
  if (!SHARD_CHAR_PATTERN.test(shard)) return undefined;
  return RUN_OPS_ID_CORE_PATTERN.test(body.slice(0, RUN_OPS_ID_CORE_LENGTH)) ? shard : undefined;
}

/** Parse a `run_`-prefixed friendly id; anything not a well-formed v1/gen-2 id is legacy. */
export function parseRunId(id: string): ParsedRunId {
  if (!id.startsWith("run_")) return LEGACY_RUN_ID;
  const body = id.slice(4);

  const v1 = parseRunOpsIdBody(body);
  if (v1) return { format: "b32hex", table: "partitioned", ...v1 };

  const v2 = parseRunOpsIdV2Body(body);
  if (v2) return { format: "b32hexV2", table: "partitioned", ...v2 };

  return LEGACY_RUN_ID;
}

// Waitpoint ids reuse the run-ops body layout — 24-char base32hex core, then a
// positional char, then a version char — so the body parses positionally instead of
// splitting on "_". Index 24 carries the TYPE (the slot a run uses for its region or
// shard char), which leaves room to move to a shard char under a later version.
export const WAITPOINT_ID_VERSION = "w";
export const WAITPOINT_ID_TYPE_INDEX = RUN_OPS_ID_REGION_INDEX;

export type WaitpointIdType = "RUN" | "BATCH" | "DATETIME" | "MANUAL";

// "w" sits OUTSIDE the base32hex alphabet [0-9a-v], so the version char can never be
// mistaken for a core char, and it can never collide with a numeric run generation.
const WAITPOINT_TYPE_CHARS: Readonly<Record<WaitpointIdType, string>> = {
  RUN: "r",
  BATCH: "b",
  DATETIME: "d",
  MANUAL: "m",
};

const WAITPOINT_TYPES_BY_CHAR: Readonly<Record<string, WaitpointIdType>> = {
  r: "RUN",
  b: "BATCH",
  d: "DATETIME",
  m: "MANUAL",
};

export type ParsedWaitpointId =
  | { format: "b32hexW"; type: WaitpointIdType; timestamp: Date }
  | { format: "legacy" };

const LEGACY_WAITPOINT_ID: ParsedWaitpointId = { format: "legacy" };

/**
 * Mint a standalone waitpoint id body (26 chars, no prefix) for DATETIME and MANUAL: a
 * fresh core, the type char, then the waitpoint version char.
 */
export function generateWaitpointId(type: WaitpointIdType): string {
  return `${mintRunOpsIdCore()}${WAITPOINT_TYPE_CHARS[type]}${WAITPOINT_ID_VERSION}`;
}

/**
 * Derive the 1:1 waitpoint id body for a RUN or BATCH anchor by reusing the anchor's
 * 24-char core. Pure, so create-if-absent is idempotent without a lock. Returns
 * undefined when the anchor is not a run-ops id, which is the caller's signal to mint a
 * legacy waitpoint instead.
 *
 * Only the core survives: the anchor's region or shard char and its version char are
 * both replaced. So the anchor id is NOT recoverable from the waitpoint id — the reverse
 * direction uses the completedBy* back-pointer.
 */
export function deriveWaitpointIdFromAnchor(
  anchorId: string,
  type: WaitpointIdType
): string | undefined {
  const body = stripAnchorPrefix(anchorId);
  if (!parseRunOpsIdBody(body) && !parseRunOpsIdV2Body(body)) {
    return undefined;
  }

  return `${body.slice(0, RUN_OPS_ID_CORE_LENGTH)}${WAITPOINT_TYPE_CHARS[type]}${WAITPOINT_ID_VERSION}`;
}

/**
 * Classify a waitpoint id. Accepts the prefixed (`waitpoint_<body>`) and bare forms, but
 * NOT another entity's prefix (`run_`, `batch_`, ...) — this is the discriminator a
 * later ticket uses to route a possibly customer-supplied id, so a foreign prefix must
 * classify legacy rather than have its body reinterpreted as a waitpoint id. Total:
 * never throws.
 */
export function parseWaitpointId(id: string): ParsedWaitpointId {
  const body = stripWaitpointIdPrefix(id);
  if (body.length !== RUN_OPS_ID_LENGTH) return LEGACY_WAITPOINT_ID;
  if (body[RUN_OPS_ID_VERSION_INDEX] !== WAITPOINT_ID_VERSION) return LEGACY_WAITPOINT_ID;

  const type = WAITPOINT_TYPES_BY_CHAR[body[WAITPOINT_ID_TYPE_INDEX] ?? ""];
  if (!type) return LEGACY_WAITPOINT_ID;

  const timestamp = parseRunOpsIdCoreTimestamp(body);
  if (timestamp === undefined) return LEGACY_WAITPOINT_ID;

  return { format: "b32hexW", type, timestamp };
}

// Strip any `<prefix>_` if present. Prefix-agnostic is correct ONLY here: the caller
// already knows anchorId names a run or batch anchor, so there is no foreign prefix to
// guard against. Do not reuse for parseWaitpointId — see stripWaitpointIdPrefix.
function stripAnchorPrefix(id: string): string {
  const underscore = id.indexOf("_");
  return underscore === -1 ? id : id.slice(underscore + 1);
}

const WAITPOINT_ID_PREFIX = "waitpoint_";

// Strip the `waitpoint_` prefix if present; any other prefix, or a bare body, is left
// as-is. Unlike stripAnchorPrefix, this must never strip a foreign prefix down to a body
// that then happens to pass the run-ops shape check.
function stripWaitpointIdPrefix(id: string): string {
  return id.startsWith(WAITPOINT_ID_PREFIX) ? id.slice(WAITPOINT_ID_PREFIX.length) : id;
}

export function generateInternalId(): string {
  return cuid();
}

/** Convert an internal ID to a friendly ID */
export function toFriendlyId(entityName: string, internalId: string): string {
  if (!entityName) {
    throw new Error("Entity name cannot be empty");
  }

  if (!internalId) {
    throw new Error("Internal ID cannot be empty");
  }

  if (internalId.startsWith(`${entityName}_`)) {
    return internalId;
  }

  return `${entityName}_${internalId}`;
}

/** Convert a friendly ID to an internal ID */
export function fromFriendlyId(friendlyId: string, expectedEntityName?: string): string {
  if (!friendlyId) {
    throw new Error("Friendly ID cannot be empty");
  }

  const parts = friendlyId.split("_");

  if (parts.length !== 2) {
    throw new Error("Invalid friendly ID format");
  }

  const [entityName, internalId] = parts;

  if (!entityName) {
    throw new Error("Entity name cannot be empty");
  }

  if (!internalId) {
    throw new Error("Internal ID cannot be empty");
  }

  if (expectedEntityName && entityName !== expectedEntityName) {
    throw new Error(`Invalid entity name: ${entityName}`);
  }

  return internalId;
}

export class IdUtil {
  constructor(private entityName: string) {}

  generate() {
    const internalId = generateInternalId();

    return {
      id: internalId,
      friendlyId: this.toFriendlyId(internalId),
    };
  }

  toFriendlyId(internalId: string) {
    return toFriendlyId(this.entityName, internalId);
  }

  fromFriendlyId(friendlyId: string) {
    return fromFriendlyId(friendlyId);
  }

  /** Will convert friendlyIds, and will leave ids as they are */
  toId(value: string) {
    if (value.startsWith(`${this.entityName}_`)) {
      return fromFriendlyId(value);
    }

    return value;
  }
}

export const BackgroundWorkerId = new IdUtil("worker");
export const CheckpointId = new IdUtil("checkpoint");
export const QueueId = new IdUtil("queue");
export const RunId = new IdUtil("run");
export const SnapshotId = new IdUtil("snapshot");
export const WaitpointId = new IdUtil("waitpoint");
export const BatchId = new IdUtil("batch");
export const BulkActionId = new IdUtil("bulk");
export const AttemptId = new IdUtil("attempt");
export const ErrorId = new IdUtil("error");
export const SessionId = new IdUtil("session");
export const WebhookEndpointId = new IdUtil("wh"); // wh_...

/**
 * Whether an endpoint id is a generated `wh_` id. Declared endpoint ids can't start with `wh_`, so the
 * prefix alone tells the two apart.
 */
export function isWebhookEndpointFriendlyId(id: string): boolean {
  return id.startsWith("wh_");
}

/**
 * Webhook delivery id: encodes the partition key (`retentionDays`, `createdAt`) so a lookup by id
 * prunes to one partition. The body is `base32hex(6-byte big-endian unix ms timestamp + 9 CSPRNG
 * bytes)` (24 chars), the retention class code, and version char "2", prefixed `whd_`. The engine
 * stamps the row with the mint timestamp and class. Version "1" ids (no class char) only exist for
 * deliveries minted before classes, so their timestamp still parses.
 */
const WEBHOOK_DELIVERY_ID_PREFIX = "whd";
const WEBHOOK_DELIVERY_ID_TIMESTAMP_BYTES = 6;
const WEBHOOK_DELIVERY_ID_CORE_BYTES = 15;
const WEBHOOK_DELIVERY_ID_CORE_LENGTH = 24;
const WEBHOOK_DELIVERY_ID_VERSION = "2";
const WEBHOOK_DELIVERY_ID_BODY_LENGTH = 26;
const WEBHOOK_DELIVERY_ID_V1_VERSION = "1";
const WEBHOOK_DELIVERY_ID_V1_BODY_LENGTH = 25;

function webhookDeliveryIdBody(idOrFriendlyId: string): string {
  return idOrFriendlyId.startsWith(`${WEBHOOK_DELIVERY_ID_PREFIX}_`)
    ? idOrFriendlyId.slice(WEBHOOK_DELIVERY_ID_PREFIX.length + 1)
    : idOrFriendlyId;
}

function isWebhookDeliveryIdV2(body: string): boolean {
  return (
    body.length === WEBHOOK_DELIVERY_ID_BODY_LENGTH &&
    body[WEBHOOK_DELIVERY_ID_BODY_LENGTH - 1] === WEBHOOK_DELIVERY_ID_VERSION
  );
}

function isWebhookDeliveryIdV1(body: string): boolean {
  return (
    body.length === WEBHOOK_DELIVERY_ID_V1_BODY_LENGTH &&
    body[WEBHOOK_DELIVERY_ID_CORE_LENGTH] === WEBHOOK_DELIVERY_ID_V1_VERSION
  );
}

export const WebhookDeliveryId = {
  /**
   * Mint a delivery id for a retention class. The row's `createdAt` and `retentionDays` MUST be set
   * to the returned `timestamp` and `retentionDays`, which {@link WebhookDeliveryId.parseTimestamp}
   * and {@link WebhookDeliveryId.parseRetentionDays} recover. `timestamp` defaults to now; pass one
   * only to backfill or seed rows with a past `createdAt`.
   */
  generate({
    retentionDays,
    timestamp = new Date(),
  }: {
    retentionDays: number;
    timestamp?: Date;
  }): {
    id: string;
    friendlyId: string;
    timestamp: Date;
    retentionDays: number;
  } {
    const retentionClass = webhookDeliveryRetentionClass(retentionDays);
    if (!retentionClass) {
      throw new Error(`no webhook delivery retention class for ${retentionDays} days`);
    }
    const core = new Uint8Array(WEBHOOK_DELIVERY_ID_CORE_BYTES);
    let ms = timestamp.getTime();
    for (let i = WEBHOOK_DELIVERY_ID_TIMESTAMP_BYTES - 1; i >= 0; i--) {
      core[i] = ms % 256;
      ms = Math.floor(ms / 256);
    }
    getRandomValues(core.subarray(WEBHOOK_DELIVERY_ID_TIMESTAMP_BYTES));
    const id = `${base32hexEncode(core)}${retentionClass.code}${WEBHOOK_DELIVERY_ID_VERSION}`;
    return {
      id,
      friendlyId: `${WEBHOOK_DELIVERY_ID_PREFIX}_${id}`,
      timestamp,
      retentionDays: retentionClass.days,
    };
  },

  toFriendlyId(id: string): string {
    return id.startsWith(`${WEBHOOK_DELIVERY_ID_PREFIX}_`)
      ? id
      : `${WEBHOOK_DELIVERY_ID_PREFIX}_${id}`;
  },

  toId(idOrFriendlyId: string): string {
    return webhookDeliveryIdBody(idOrFriendlyId);
  },

  /**
   * Decode the mint timestamp (== the row's `createdAt` partition key) from an id or friendlyId.
   * Returns `undefined` if the value is not a well-formed time-encoded id.
   */
  parseTimestamp(idOrFriendlyId: string): Date | undefined {
    const body = webhookDeliveryIdBody(idOrFriendlyId);
    if (!isWebhookDeliveryIdV2(body) && !isWebhookDeliveryIdV1(body)) return undefined;
    let core: Uint8Array;
    try {
      core = base32hexDecode(body.slice(0, WEBHOOK_DELIVERY_ID_CORE_LENGTH));
    } catch {
      return undefined;
    }
    let ms = 0;
    for (let i = 0; i < WEBHOOK_DELIVERY_ID_TIMESTAMP_BYTES; i++) {
      ms = ms * 256 + (core[i] ?? 0);
    }
    return new Date(ms);
  },

  /**
   * Decode the retention class (== the row's `retentionDays` partition key) from an id or
   * friendlyId. Returns `undefined` for a v1 id, which has no class, or a malformed one.
   */
  parseRetentionDays(idOrFriendlyId: string): number | undefined {
    const body = webhookDeliveryIdBody(idOrFriendlyId);
    if (!isWebhookDeliveryIdV2(body)) return undefined;
    return webhookDeliveryRetentionClassByCode(body[WEBHOOK_DELIVERY_ID_CORE_LENGTH]!)?.days;
  },
};

export class IdGenerator {
  private alphabet: string;
  private length: number;
  private prefix: string;

  constructor({ alphabet, length, prefix }: { alphabet: string; length: number; prefix: string }) {
    this.alphabet = alphabet;
    this.length = length;
    this.prefix = prefix;
  }

  generate(): string {
    return `${this.prefix}${customAlphabet(this.alphabet, this.length)()}`;
  }
}

/** The name of the runner created to cold start a run's attempt. */
export function runnerIdForAttempt(runFriendlyId: string, attemptNumber?: number): string {
  const parts = ["runner", runFriendlyId.replace("run_", "")];

  if (attemptNumber && attemptNumber > 1) {
    parts.push(`attempt-${attemptNumber}`);
  }

  return parts.join("-");
}

/** The name of the runner created to restore a run from a checkpoint. */
export function runnerIdForRestore(runFriendlyId: string, checkpointId: string): string {
  return `runner-${runFriendlyId.replace("run_", "")}-${checkpointId.slice(-8)}`;
}

/** Matches the names `runnerIdForAttempt` and `runnerIdForRestore` give. */
export const RUNNER_ID_PATTERN =
  /^runner-[a-z0-9]{1,40}(?:-attempt-[1-9][0-9]{0,5}|-[a-z0-9]{8})?$/;
