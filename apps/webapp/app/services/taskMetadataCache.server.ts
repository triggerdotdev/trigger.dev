import type { Redis, Result, Callback } from "ioredis";
import { parseGates } from "@internal/run-engine";
import { BufferConfig, RunExecutionPolicy } from "@trigger.dev/core/v3";
import type { TaskTriggerSource } from "@trigger.dev/database";
import { logger } from "./logger.server";

export type TaskMetadataGate = { queue: string; concurrencyKey?: string };

export type TaskMetadataEntry = {
  slug: string;
  ttl: string | null;
  triggerSource: TaskTriggerSource;
  /** Null for standard tasks. */
  executionPolicy: RunExecutionPolicy | null;
  queueId: string | null;
  queueName: string;
  /** Task-declared gates, applied to every trigger that does not override them. */
  gates: TaskMetadataGate[] | null;
  /** Window settings of a BUFFERED task, null otherwise. */
  buffer?: BufferConfig | null;
  /**
   * The template key of the worker's deployment, set on reads only. It is stored once per hash,
   * not per slug, and writers pass it separately.
   */
  templateKey?: string | null;
};

export interface TaskMetadataCache {
  /** Read a slug's metadata from the env keyspace (current pointer). */
  getCurrent(envId: string, slug: string): Promise<TaskMetadataEntry | null>;
  /** Read a slug's metadata from the by-worker keyspace (locked-version lookups). */
  getByWorker(workerId: string, slug: string): Promise<TaskMetadataEntry | null>;
  /**
   * Atomically replace both `task-meta:env:{envId}` and
   * `task-meta:by-worker:{workerId}` with the given entries. Used at deploy
   * promotion sites where the worker just became current for the env.
   */
  populateByCurrentWorker(
    envId: string,
    workerId: string,
    entries: TaskMetadataEntry[],
    templateKey?: string | null
  ): Promise<void>;
  /**
   * Replace `task-meta:by-worker:{workerId}` only. Used at deploy build sites
   * (V4) where the worker is created but not yet promoted.
   */
  populateByWorker(workerId: string, entries: TaskMetadataEntry[]): Promise<void>;
  /**
   * Atomically upsert one slug in both keyspaces. Used by the non-locked
   * read-path back-fill. The env-keyspace TTL is only set when no TTL is
   * present (preserves the promotion boundary); the by-worker TTL is
   * refreshed on every call (sliding expiry).
   */
  setByCurrentWorker(
    envId: string,
    workerId: string,
    entry: TaskMetadataEntry,
    templateKey?: string | null
  ): Promise<void>;
  /**
   * Upsert one slug in `task-meta:by-worker:{workerId}` only. Used by the
   * locked-version read-path back-fill; refreshes the by-worker TTL.
   */
  setByWorker(
    workerId: string,
    entry: TaskMetadataEntry,
    templateKey?: string | null
  ): Promise<void>;
  /**
   * Store a deployment's template key after its build, in the by-worker hash, and in the env hash
   * only while `workerId` still owns it, so a late build cannot stamp a newer promotion.
   */
  setTemplateKey(envId: string, workerId: string, templateKey: string): Promise<void>;
}

export type RedisTaskMetadataCacheOptions = {
  redis: Redis;
  /** Safety TTL on `task-meta:env:{envId}`. Default 24h. Use 0 for no expiry. */
  currentEnvTtlSeconds?: number;
  /** Idle TTL on `task-meta:by-worker:{workerId}`. Default 30d. Use 0 for no expiry. */
  byWorkerTtlSeconds?: number;
};

/**
 * BackgroundWorkerTask.gates is an untyped Json column; keep only well-shaped
 * entries so a malformed value can never fail a trigger.
 */
export function parseTaskGates(gates: unknown): TaskMetadataGate[] | null {
  const parsed = parseGates(gates);
  return parsed.length > 0 ? parsed : null;
}

/** A BUFFERED task keeps its window settings in BackgroundWorkerTask.config. */
export function parseBufferConfig(triggerSource: TaskTriggerSource, config: unknown) {
  if (triggerSource !== "BUFFERED") return null;
  const parsed = BufferConfig.safeParse(config);
  return parsed.success ? parsed.data : null;
}

/** A malformed stored policy must fail closed rather than run with standard access. */
export function parseExecutionPolicy(policy: unknown): RunExecutionPolicy | null {
  if (policy === null || policy === undefined) return null;
  return RunExecutionPolicy.parse(policy);
}

type EncodedEntry = {
  t: string | null;
  k: TaskTriggerSource;
  q: string | null;
  n: string;
  g?: TaskMetadataGate[] | null;
  /** Null for standard tasks. Absent means the entry predates policies and must be re-read. */
  p?: RunExecutionPolicy | null;
  /** Buffer window settings, BUFFERED tasks only. */
  b?: BufferConfig | null;
};

function encode(entry: TaskMetadataEntry): string {
  const payload: EncodedEntry = {
    t: entry.ttl,
    k: entry.triggerSource,
    q: entry.queueId,
    n: entry.queueName,
    g: entry.gates,
    p: entry.executionPolicy,
    ...(entry.buffer ? { b: entry.buffer } : {}),
  };
  return JSON.stringify(payload);
}

function decode(slug: string, raw: string): TaskMetadataEntry | null {
  try {
    const parsed = JSON.parse(raw) as EncodedEntry;
    // An entry without a policy field may belong to a sandbox task, so it is treated as a miss.
    if (parsed.p === undefined) return null;
    return {
      slug,
      ttl: parsed.t,
      triggerSource: parsed.k,
      queueId: parsed.q,
      queueName: parsed.n,
      gates: parseTaskGates(parsed.g ?? null),
      executionPolicy: parseExecutionPolicy(parsed.p),
      buffer: parsed.b ?? null,
    };
  } catch (error) {
    logger.error("Failed to decode task metadata cache entry", { slug, error });
    return null;
  }
}

function currentEnvKey(envId: string): string {
  return `task-meta:env:${envId}`;
}

function byWorkerKey(workerId: string): string {
  return `task-meta:by-worker:${workerId}`;
}

/**
 * Reserved hash field for the template key of the worker's deployment. A missing field means no
 * key. Back-fills only ever add it, so a back-fill that read the row before the key was stored
 * cannot remove it.
 */
const TEMPLATE_KEY_FIELD = "__template_key";

/**
 * Atomically replace a single HASH's contents and reset its TTL.
 *
 * KEYS[1] = hash key
 * ARGV[1] = ttl seconds (0 = no TTL)
 * ARGV[2..N] = alternating field, value pairs
 *
 * Used only for by-worker hashes, so it keeps the hash's template key.
 */
const REPLACE_HASH_LUA = `
local templateKey = redis.call("HGET", KEYS[1], "${TEMPLATE_KEY_FIELD}")
redis.call("DEL", KEYS[1])
if #ARGV > 1 then
  local fv = {}
  for i = 2, #ARGV do
    fv[#fv + 1] = ARGV[i]
  end
  redis.call("HSET", KEYS[1], unpack(fv))
end
if templateKey then
  redis.call("HSET", KEYS[1], "${TEMPLATE_KEY_FIELD}", templateKey)
end
local ttl = tonumber(ARGV[1])
if ttl and ttl > 0 then
  redis.call("EXPIRE", KEYS[1], ttl)
end
return 1
`;

/**
 * Reserved field name on env hashes that records the worker currently
 * "owning" the env keyspace. The back-fill Lua script reads this and skips
 * its env-side write if the owner has flipped — closing the race where a
 * concurrent promotion atomically replaces the env hash between a resolver's
 * PG read and its back-fill write. Customer task slugs are kebab/camelCase
 * and never start with `__`, so collisions are not a concern; an accidental
 * `getCurrent(envId, "__owner_worker_id")` would JSON.parse-fail and fall
 * back to PG, not corrupt anything.
 */
const OWNER_FIELD = "__owner_worker_id";

/**
 * Atomically replace BOTH keyspaces in one Redis transaction. Used at deploy
 * promotion — the worker just became current for the env, so the env keyspace
 * and the worker keyspace get the same field set, and the env hash is
 * stamped with the new owner workerId.
 *
 * KEYS[1] = env hash key
 * KEYS[2] = by-worker hash key
 * ARGV[1] = env ttl seconds (0 = no TTL)
 * ARGV[2] = by-worker ttl seconds (0 = no TTL)
 * ARGV[3] = workerId (env-hash owner marker)
 * ARGV[4] = template key ("" = none)
 * ARGV[5..N] = alternating field, value pairs (same for both hashes)
 *
 * With no key in ARGV[4], the by-worker hash's key is kept: a build can store it after the
 * caller read the deployment row.
 */
const REPLACE_TWO_HASHES_LUA = `
local templateKey = ARGV[4]
if templateKey == "" then
  templateKey = redis.call("HGET", KEYS[2], "${TEMPLATE_KEY_FIELD}") or ""
end
redis.call("DEL", KEYS[1])
redis.call("DEL", KEYS[2])
if #ARGV > 4 then
  local fv = {}
  for i = 5, #ARGV do
    fv[#fv + 1] = ARGV[i]
  end
  redis.call("HSET", KEYS[1], unpack(fv))
  redis.call("HSET", KEYS[2], unpack(fv))
end
if templateKey ~= "" then
  redis.call("HSET", KEYS[1], "${TEMPLATE_KEY_FIELD}", templateKey)
  redis.call("HSET", KEYS[2], "${TEMPLATE_KEY_FIELD}", templateKey)
end
redis.call("HSET", KEYS[1], "${OWNER_FIELD}", ARGV[3])
local envTtl = tonumber(ARGV[1])
if envTtl and envTtl > 0 then
  redis.call("EXPIRE", KEYS[1], envTtl)
end
local workerTtl = tonumber(ARGV[2])
if workerTtl and workerTtl > 0 then
  redis.call("EXPIRE", KEYS[2], workerTtl)
end
return 1
`;

/**
 * Set a single field and refresh the HASH TTL. Used by the locked-version
 * back-fill path — sliding expiry keeps active workers warm.
 *
 * KEYS[1] = hash key
 * ARGV[1] = ttl seconds (0 = no TTL refresh)
 * ARGV[2] = field
 * ARGV[3] = value
 * ARGV[4] = template key ("" = none)
 */
const SET_FIELD_REFRESH_TTL_LUA = `
redis.call("HSET", KEYS[1], ARGV[2], ARGV[3])
if ARGV[4] ~= "" then
  redis.call("HSET", KEYS[1], "${TEMPLATE_KEY_FIELD}", ARGV[4])
end
local ttl = tonumber(ARGV[1])
if ttl and ttl > 0 then
  redis.call("EXPIRE", KEYS[1], ttl)
end
return 1
`;

/**
 * Atomically upsert one field in BOTH keyspaces. Used by the non-locked
 * back-fill path.
 *
 * The by-worker hash always gets written (the key contains the workerId, so
 * stale data lands in a dead worker's keyspace and is never read by anyone
 * not pinned to that version).
 *
 * The env hash is CAS-guarded by `${OWNER_FIELD}`: if a concurrent promotion
 * has replaced the hash between this resolver's PG read and this write, the
 * stored owner won't match the workerId the back-filler resolved to, so the
 * env write is skipped — preventing the back-fill from overwriting a freshly
 * promoted slug with stale data from the previous worker.
 *
 * KEYS[1] = env hash key
 * KEYS[2] = by-worker hash key
 * ARGV[1] = env ttl seconds (0 = no TTL)
 * ARGV[2] = by-worker ttl seconds (0 = no TTL)
 * ARGV[3] = writer's expected env-hash owner workerId
 * ARGV[4] = field
 * ARGV[5] = value
 * ARGV[6] = template key ("" = none)
 */
const SET_TWO_FIELDS_LUA = `
redis.call("HSET", KEYS[2], ARGV[4], ARGV[5])
if ARGV[6] ~= "" then
  redis.call("HSET", KEYS[2], "${TEMPLATE_KEY_FIELD}", ARGV[6])
end
local workerTtl = tonumber(ARGV[2])
if workerTtl and workerTtl > 0 then
  redis.call("EXPIRE", KEYS[2], workerTtl)
end

local owner = redis.call("HGET", KEYS[1], "${OWNER_FIELD}")
if owner == false or owner == ARGV[3] then
  redis.call("HSET", KEYS[1], ARGV[4], ARGV[5])
  if ARGV[6] ~= "" then
    redis.call("HSET", KEYS[1], "${TEMPLATE_KEY_FIELD}", ARGV[6])
  end
  if owner == false then
    redis.call("HSET", KEYS[1], "${OWNER_FIELD}", ARGV[3])
  end
  local envTtl = tonumber(ARGV[1])
  if envTtl and envTtl > 0 and redis.call("TTL", KEYS[1]) == -1 then
    redis.call("EXPIRE", KEYS[1], envTtl)
  end
end
return 1
`;

/**
 * Store a template key after its build. The by-worker hash is keyed by the worker, so it always
 * gets the key (a promotion that read the row before the build copies it from there). The env
 * hash is CAS-guarded by `${OWNER_FIELD}`: a promotion of a newer worker owns it and must keep
 * its own key. A missing env hash is left to the read-path back-fill.
 *
 * KEYS[1] = env hash key
 * KEYS[2] = by-worker hash key
 * ARGV[1] = workerId whose deployment got the key
 * ARGV[2] = template key
 * ARGV[3] = by-worker ttl seconds (0 = no TTL), set only when the hash has none
 */
const SET_TEMPLATE_KEY_LUA = `
redis.call("HSET", KEYS[2], "${TEMPLATE_KEY_FIELD}", ARGV[2])
local workerTtl = tonumber(ARGV[3])
if workerTtl and workerTtl > 0 and redis.call("TTL", KEYS[2]) == -1 then
  redis.call("EXPIRE", KEYS[2], workerTtl)
end
if redis.call("HGET", KEYS[1], "${OWNER_FIELD}") == ARGV[1] then
  redis.call("HSET", KEYS[1], "${TEMPLATE_KEY_FIELD}", ARGV[2])
end
return 1
`;

declare module "ioredis" {
  interface RedisCommander<Context> {
    taskMetaReplaceHash(
      key: string,
      ttlSeconds: string,
      ...fieldValues: string[]
    ): Result<number, Context>;
    taskMetaReplaceTwoHashes(
      envKey: string,
      workerKey: string,
      envTtlSeconds: string,
      workerTtlSeconds: string,
      workerId: string,
      templateKey: string,
      ...fieldValues: string[]
    ): Result<number, Context>;
    taskMetaSetFieldRefreshTtl(
      key: string,
      ttlSeconds: string,
      field: string,
      value: string,
      templateKey: string,
      callback?: Callback<number>
    ): Result<number, Context>;
    taskMetaSetTwoFields(
      envKey: string,
      workerKey: string,
      envTtlSeconds: string,
      workerTtlSeconds: string,
      workerId: string,
      field: string,
      value: string,
      templateKey: string,
      callback?: Callback<number>
    ): Result<number, Context>;
    taskMetaSetTemplateKey(
      envKey: string,
      workerKey: string,
      workerId: string,
      templateKey: string,
      workerTtlSeconds: string,
      callback?: Callback<number>
    ): Result<number, Context>;
  }
}

export class RedisTaskMetadataCache implements TaskMetadataCache {
  private readonly redis: Redis;
  private readonly currentEnvTtlSeconds: number;
  private readonly byWorkerTtlSeconds: number;

  constructor(options: RedisTaskMetadataCacheOptions) {
    this.redis = options.redis;
    this.currentEnvTtlSeconds = options.currentEnvTtlSeconds ?? 86400;
    this.byWorkerTtlSeconds = options.byWorkerTtlSeconds ?? 30 * 24 * 60 * 60;

    this.redis.defineCommand("taskMetaReplaceHash", {
      numberOfKeys: 1,
      lua: REPLACE_HASH_LUA,
    });
    this.redis.defineCommand("taskMetaReplaceTwoHashes", {
      numberOfKeys: 2,
      lua: REPLACE_TWO_HASHES_LUA,
    });
    this.redis.defineCommand("taskMetaSetFieldRefreshTtl", {
      numberOfKeys: 1,
      lua: SET_FIELD_REFRESH_TTL_LUA,
    });
    this.redis.defineCommand("taskMetaSetTwoFields", {
      numberOfKeys: 2,
      lua: SET_TWO_FIELDS_LUA,
    });
    this.redis.defineCommand("taskMetaSetTemplateKey", {
      numberOfKeys: 2,
      lua: SET_TEMPLATE_KEY_LUA,
    });
  }

  async getCurrent(envId: string, slug: string): Promise<TaskMetadataEntry | null> {
    return this.#get(currentEnvKey(envId), slug);
  }

  async getByWorker(workerId: string, slug: string): Promise<TaskMetadataEntry | null> {
    return this.#get(byWorkerKey(workerId), slug);
  }

  async populateByCurrentWorker(
    envId: string,
    workerId: string,
    entries: TaskMetadataEntry[],
    templateKey?: string | null
  ): Promise<void> {
    try {
      // Always invoke the script — empty `entries` is valid and causes both
      // keyspaces to be cleared (DEL + no HSET), which is the right behavior
      // when promoting a worker with no tasks.
      const fieldValues: string[] = [];
      for (const entry of entries) {
        fieldValues.push(entry.slug, encode(entry));
      }
      await this.redis.taskMetaReplaceTwoHashes(
        currentEnvKey(envId),
        byWorkerKey(workerId),
        String(this.currentEnvTtlSeconds),
        String(this.byWorkerTtlSeconds),
        workerId,
        templateKey ?? "",
        ...fieldValues
      );
    } catch (error) {
      logger.error("Failed to populate task metadata cache (current worker)", {
        envId,
        workerId,
        error,
      });
    }
  }

  async populateByWorker(workerId: string, entries: TaskMetadataEntry[]): Promise<void> {
    try {
      // Always invoke the script — empty `entries` clears the keyspace.
      const fieldValues: string[] = [];
      for (const entry of entries) {
        fieldValues.push(entry.slug, encode(entry));
      }
      await this.redis.taskMetaReplaceHash(
        byWorkerKey(workerId),
        String(this.byWorkerTtlSeconds),
        ...fieldValues
      );
    } catch (error) {
      logger.error("Failed to populate task metadata cache (by worker)", {
        workerId,
        error,
      });
    }
  }

  async setByCurrentWorker(
    envId: string,
    workerId: string,
    entry: TaskMetadataEntry,
    templateKey?: string | null
  ): Promise<void> {
    try {
      await this.redis.taskMetaSetTwoFields(
        currentEnvKey(envId),
        byWorkerKey(workerId),
        String(this.currentEnvTtlSeconds),
        String(this.byWorkerTtlSeconds),
        workerId,
        entry.slug,
        encode(entry),
        templateKey ?? ""
      );
    } catch (error) {
      logger.error("Failed to set task metadata cache field (current worker)", {
        envId,
        workerId,
        slug: entry.slug,
        error,
      });
    }
  }

  async setByWorker(
    workerId: string,
    entry: TaskMetadataEntry,
    templateKey?: string | null
  ): Promise<void> {
    try {
      await this.redis.taskMetaSetFieldRefreshTtl(
        byWorkerKey(workerId),
        String(this.byWorkerTtlSeconds),
        entry.slug,
        encode(entry),
        templateKey ?? ""
      );
    } catch (error) {
      logger.error("Failed to set task metadata cache field (by worker)", {
        workerId,
        slug: entry.slug,
        error,
      });
    }
  }

  async setTemplateKey(envId: string, workerId: string, templateKey: string): Promise<void> {
    try {
      await this.redis.taskMetaSetTemplateKey(
        currentEnvKey(envId),
        byWorkerKey(workerId),
        workerId,
        templateKey,
        String(this.byWorkerTtlSeconds)
      );
    } catch (error) {
      logger.error("Failed to set task metadata template key", { envId, workerId, error });
    }
  }

  async #get(key: string, slug: string): Promise<TaskMetadataEntry | null> {
    try {
      const [raw, templateKey] = await this.redis.hmget(key, slug, TEMPLATE_KEY_FIELD);
      if (!raw) return null;
      const entry = decode(slug, raw);
      return entry ? { ...entry, templateKey: templateKey ?? null } : null;
    } catch (error) {
      logger.error("Failed to read task metadata from cache", { key, slug, error });
      return null;
    }
  }
}

export class NoopTaskMetadataCache implements TaskMetadataCache {
  async getCurrent(): Promise<TaskMetadataEntry | null> {
    return null;
  }

  async getByWorker(): Promise<TaskMetadataEntry | null> {
    return null;
  }

  async populateByCurrentWorker(): Promise<void> {
    // intentionally empty
  }

  async populateByWorker(): Promise<void> {
    // intentionally empty
  }

  async setByCurrentWorker(): Promise<void> {
    // intentionally empty
  }

  async setByWorker(): Promise<void> {
    // intentionally empty
  }

  async setTemplateKey(): Promise<void> {
    // intentionally empty
  }
}
