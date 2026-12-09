import { ClickHouse, setQueryObserver, type ClickHouseSettings } from "@internal/clickhouse";
import { createHash } from "crypto";
import {
  ClickhouseEventRepository,
  DEFAULT_MAX_ERROR_MATCHES,
  DEFAULT_MAX_KEY_ROWS,
} from "~/v3/eventRepository/clickhouseEventRepository.server";
import { env } from "~/env.server";
import { clampToEmergencySpanCap } from "~/v3/eventRepository/emergencySpanCap.server";
import { singleton } from "~/utils/singleton";
import type { OrganizationDataStoresRegistry } from "~/services/dataStores/organizationDataStoresRegistry.server";
import type { ParsedDataStore } from "~/services/dataStores/organizationDataStoreConfigSchemas.server";
import { type IEventRepository } from "~/v3/eventRepository/eventRepository.types";
import { effectiveEventStore } from "~/v3/eventRepository/effectiveEventStore";
import { requestFeatureQueryObserver } from "~/services/requestFeature.server";
import { withQueryLabelAttributes } from "~/services/queryLabels.server";

// Labels and totals ClickHouse queries made inside a feature-labelled request.
setQueryObserver(withQueryLabelAttributes(requestFeatureQueryObserver));

// Declared before the singletons below, which initialize clients at module load.
const LOGS_LIST_REQUEST_TIMEOUT_MARGIN_SECONDS = 5;

// ---------------------------------------------------------------------------
// Default clients (singleton per process)
// ---------------------------------------------------------------------------

const defaultClickhouseClient = singleton("clickhouseClient", initializeClickhouseClient);

function initializeClickhouseClient() {
  const url = new URL(env.CLICKHOUSE_URL);
  url.searchParams.delete("secure");

  console.log(`🗃️  Clickhouse service enabled to host ${url.host}`);

  return new ClickHouse({
    url: url.toString(),
    name: "clickhouse-instance",
    keepAlive: {
      enabled: env.CLICKHOUSE_KEEP_ALIVE_ENABLED === "1",
      idleSocketTtl: env.CLICKHOUSE_KEEP_ALIVE_IDLE_SOCKET_TTL_MS,
    },
    logLevel: env.CLICKHOUSE_LOG_LEVEL,
    compression: { request: true },
    maxOpenConnections: env.CLICKHOUSE_MAX_OPEN_CONNECTIONS,
  });
}

const defaultLogsClickhouseClient = singleton(
  "logsClickhouseClient",
  initializeLogsClickhouseClient
);

function getLogsListClickhouseSettings() {
  return {
    max_memory_usage: env.CLICKHOUSE_LOGS_LIST_MAX_MEMORY_USAGE.toString(),
    max_bytes_before_external_sort:
      env.CLICKHOUSE_LOGS_LIST_MAX_BYTES_BEFORE_EXTERNAL_SORT.toString(),
    max_threads: env.CLICKHOUSE_LOGS_LIST_MAX_THREADS,
    // Cap per-part read buffers so read-in-order memory stays bounded. These exist everywhere.
    prefetch_buffer_size: env.CLICKHOUSE_LOGS_LIST_PREFETCH_BUFFER_SIZE.toString(),
    max_read_buffer_size: env.CLICKHOUSE_LOGS_LIST_MAX_READ_BUFFER_SIZE.toString(),
    // Object-storage only and newer than the buffers above, so only send it when configured to
    // avoid UNKNOWN_SETTING failures against older self-hosted ClickHouse that lack it.
    ...(env.CLICKHOUSE_LOGS_LIST_FILESYSTEM_CACHE_PREFER_BIGGER_BUFFER_SIZE !== undefined && {
      filesystem_cache_prefer_bigger_buffer_size:
        env.CLICKHOUSE_LOGS_LIST_FILESYSTEM_CACHE_PREFER_BIGGER_BUFFER_SIZE,
    }),
    // No max_rows_to_read: ClickHouse checks it against the estimated rows of every selected
    // granule before reading, which rejects newest-first LIMIT queries on large environments that
    // would stop after a few thousand rows. max_execution_time bounds the work instead.
    ...(env.CLICKHOUSE_LOGS_LIST_MAX_EXECUTION_TIME && {
      max_execution_time: env.CLICKHOUSE_LOGS_LIST_MAX_EXECUTION_TIME,
    }),
  };
}

/** Outlasts the server-side limit so ClickHouse cancels the query and reports why. */
function getLogsListRequestTimeoutMs() {
  if (!env.CLICKHOUSE_LOGS_LIST_MAX_EXECUTION_TIME) return undefined;
  return (
    (env.CLICKHOUSE_LOGS_LIST_MAX_EXECUTION_TIME + LOGS_LIST_REQUEST_TIMEOUT_MARGIN_SECONDS) * 1000
  );
}

function initializeLogsClickhouseClient() {
  const url = new URL(
    env.LOGS_SEARCH_READER_CLICKHOUSE_URL ?? env.CLICKHOUSE_READER_URL ?? env.CLICKHOUSE_URL
  );
  url.searchParams.delete("secure");

  return new ClickHouse({
    url: url.toString(),
    name: "logs-clickhouse",
    keepAlive: {
      enabled: env.CLICKHOUSE_KEEP_ALIVE_ENABLED === "1",
      idleSocketTtl: env.CLICKHOUSE_KEEP_ALIVE_IDLE_SOCKET_TTL_MS,
    },
    logLevel: env.CLICKHOUSE_LOG_LEVEL,
    compression: { request: true },
    maxOpenConnections: env.CLICKHOUSE_MAX_OPEN_CONNECTIONS,
    requestTimeoutMs: getLogsListRequestTimeoutMs(),
    clickhouseSettings: getLogsListClickhouseSettings(),
  });
}

const defaultAdminClickhouseClient = singleton(
  "adminClickhouseClient",
  initializeAdminClickhouseClient
);

function initializeAdminClickhouseClient() {
  if (!env.ADMIN_CLICKHOUSE_URL) {
    throw new Error("ADMIN_CLICKHOUSE_URL is not set");
  }

  const url = new URL(env.ADMIN_CLICKHOUSE_URL);
  url.searchParams.delete("secure");

  return new ClickHouse({
    url: url.toString(),
    name: "admin-clickhouse",
    keepAlive: {
      enabled: env.CLICKHOUSE_KEEP_ALIVE_ENABLED === "1",
      idleSocketTtl: env.CLICKHOUSE_KEEP_ALIVE_IDLE_SOCKET_TTL_MS,
    },
    logLevel: env.CLICKHOUSE_LOG_LEVEL,
    compression: { request: true },
    maxOpenConnections: env.CLICKHOUSE_MAX_OPEN_CONNECTIONS,
  });
}

const defaultQueryClickhouseClient = singleton(
  "queryClickhouseClient",
  initializeQueryClickhouseClient
);

function initializeQueryClickhouseClient() {
  if (!env.QUERY_CLICKHOUSE_URL) {
    throw new Error("QUERY_CLICKHOUSE_URL is not set");
  }

  const url = new URL(env.QUERY_CLICKHOUSE_URL);
  url.searchParams.delete("secure");

  return new ClickHouse({
    url: url.toString(),
    name: "query-clickhouse",
    keepAlive: {
      enabled: env.CLICKHOUSE_KEEP_ALIVE_ENABLED === "1",
      idleSocketTtl: env.CLICKHOUSE_KEEP_ALIVE_IDLE_SOCKET_TTL_MS,
    },
    logLevel: env.CLICKHOUSE_LOG_LEVEL,
    compression: { request: true },
    maxOpenConnections: env.CLICKHOUSE_MAX_OPEN_CONNECTIONS,
  });
}

/** TaskRun replication to ClickHouse (`RUN_REPLICATION_CLICKHOUSE_URL`); not exported. */
const defaultRunsReplicationClickhouseClient = singleton(
  "runsReplicationClickhouseClient",
  initializeRunsReplicationClickhouseClient
);

function initializeRunsReplicationClickhouseClient(): ClickHouse {
  if (!env.RUN_REPLICATION_CLICKHOUSE_URL) {
    // Runs replication worker gates on this URL; factory may still resolve "replication" for tests.
    return defaultClickhouseClient;
  }

  const url = new URL(env.RUN_REPLICATION_CLICKHOUSE_URL);
  url.searchParams.delete("secure");

  return new ClickHouse({
    url: url.toString(),
    name: "runs-replication",
    keepAlive: {
      enabled: env.RUN_REPLICATION_KEEP_ALIVE_ENABLED === "1",
      idleSocketTtl: env.RUN_REPLICATION_KEEP_ALIVE_IDLE_SOCKET_TTL_MS,
    },
    logLevel: env.RUN_REPLICATION_CLICKHOUSE_LOG_LEVEL,
    compression: { request: true },
    maxOpenConnections: env.RUN_REPLICATION_MAX_OPEN_CONNECTIONS,
  });
}

/** Session replication to ClickHouse (`SESSION_REPLICATION_CLICKHOUSE_URL`); not exported. */
const defaultSessionsReplicationClickhouseClient = singleton(
  "sessionsReplicationClickhouseClient",
  initializeSessionsReplicationClickhouseClient
);

function initializeSessionsReplicationClickhouseClient(): ClickHouse {
  if (!env.SESSION_REPLICATION_CLICKHOUSE_URL) {
    // Sessions replication worker gates on this URL; factory may still resolve "sessions_replication" for tests.
    return defaultClickhouseClient;
  }

  const url = new URL(env.SESSION_REPLICATION_CLICKHOUSE_URL);
  url.searchParams.delete("secure");

  return new ClickHouse({
    url: url.toString(),
    name: "sessions-replication",
    keepAlive: {
      enabled: env.SESSION_REPLICATION_KEEP_ALIVE_ENABLED === "1",
      idleSocketTtl: env.SESSION_REPLICATION_KEEP_ALIVE_IDLE_SOCKET_TTL_MS,
    },
    logLevel: env.SESSION_REPLICATION_CLICKHOUSE_LOG_LEVEL,
    compression: { request: true },
    maxOpenConnections: env.SESSION_REPLICATION_MAX_OPEN_CONNECTIONS,
  });
}

const defaultWebhookDeliveriesReplicationClickhouseClient = singleton(
  "webhookDeliveriesReplicationClickhouseClient",
  initializeWebhookDeliveriesReplicationClickhouseClient
);

function initializeWebhookDeliveriesReplicationClickhouseClient(): ClickHouse {
  if (!env.WEBHOOK_DELIVERIES_REPLICATION_CLICKHOUSE_URL) {
    // Webhook deliveries replication worker gates on this URL; factory may still resolve "webhook_deliveries_replication" for tests.
    return defaultClickhouseClient;
  }

  const url = new URL(env.WEBHOOK_DELIVERIES_REPLICATION_CLICKHOUSE_URL);
  url.searchParams.delete("secure");

  return new ClickHouse({
    url: url.toString(),
    name: "webhook-deliveries-replication",
    keepAlive: {
      enabled: env.SESSION_REPLICATION_KEEP_ALIVE_ENABLED === "1",
      idleSocketTtl: env.SESSION_REPLICATION_KEEP_ALIVE_IDLE_SOCKET_TTL_MS,
    },
    logLevel: env.SESSION_REPLICATION_CLICKHOUSE_LOG_LEVEL,
    compression: { request: true },
    maxOpenConnections: env.SESSION_REPLICATION_MAX_OPEN_CONNECTIONS,
  });
}

/** Run-engine PendingVersionSystem lookup (`RUN_ENGINE_CLICKHOUSE_URL`);
 *  falls back to the default client if unset. */
const defaultRunEngineClickhouseClient = singleton(
  "runEngineClickhouseClient",
  initializeRunEngineClickhouseClient
);

function initializeRunEngineClickhouseClient(): ClickHouse {
  if (!env.RUN_ENGINE_CLICKHOUSE_URL) {
    return defaultClickhouseClient;
  }

  const url = new URL(env.RUN_ENGINE_CLICKHOUSE_URL);
  url.searchParams.delete("secure");

  return new ClickHouse({
    url: url.toString(),
    name: "run-engine-clickhouse",
    keepAlive: {
      enabled: env.RUN_ENGINE_CLICKHOUSE_KEEP_ALIVE_ENABLED === "1",
      idleSocketTtl: env.RUN_ENGINE_CLICKHOUSE_KEEP_ALIVE_IDLE_SOCKET_TTL_MS,
    },
    logLevel: env.RUN_ENGINE_CLICKHOUSE_LOG_LEVEL,
    compression: {
      request: env.RUN_ENGINE_CLICKHOUSE_COMPRESSION_REQUEST === "1",
    },
    maxOpenConnections: env.RUN_ENGINE_CLICKHOUSE_MAX_OPEN_CONNECTIONS,
  });
}

/** Realtime runs feed tag/batch id resolution (`REALTIME_BACKEND_NATIVE_CLICKHOUSE_URL`);
 *  falls back to the default client if unset. */
const defaultRealtimeClickhouseClient = singleton(
  "realtimeClickhouseClient",
  initializeRealtimeClickhouseClient
);

function initializeRealtimeClickhouseClient(): ClickHouse {
  if (!env.REALTIME_BACKEND_NATIVE_CLICKHOUSE_URL) {
    return defaultClickhouseClient;
  }

  const url = new URL(env.REALTIME_BACKEND_NATIVE_CLICKHOUSE_URL);
  url.searchParams.delete("secure");

  return new ClickHouse({
    url: url.toString(),
    name: "realtime-runs-clickhouse",
    keepAlive: {
      enabled: env.REALTIME_BACKEND_NATIVE_CLICKHOUSE_KEEP_ALIVE_ENABLED === "1",
      idleSocketTtl: env.REALTIME_BACKEND_NATIVE_CLICKHOUSE_KEEP_ALIVE_IDLE_SOCKET_TTL_MS,
    },
    logLevel: env.REALTIME_BACKEND_NATIVE_CLICKHOUSE_LOG_LEVEL,
    compression: {
      request: env.REALTIME_BACKEND_NATIVE_CLICKHOUSE_COMPRESSION_REQUEST === "1",
    },
    maxOpenConnections: env.REALTIME_BACKEND_NATIVE_CLICKHOUSE_MAX_OPEN_CONNECTIONS,
  });
}

/**
 * Server-side query protection for the runs-list read pool. Every setting here is PER-QUERY, so a
 * pathological query only ever kills itself: a slow one hits `max_execution_time`, a memory-hungry
 * one hits `max_memory_usage`, a thread-hungry one hits `max_threads`. Per-USER limits
 * (`max_*_for_user`) are deliberately NOT used: everything connects as `default`, so a per-user cap
 * would reject whichever query arrives once the shared budget is hit, punishing innocent tenants
 * for a noisy one. The node itself is protected by the server-level `max_server_memory_usage`.
 * Safe as client-level settings ONLY because this pool is read-only; on a mixed read+write pool a
 * client-level `max_execution_time` would also kill slow inserts. `readonly=2` enforces read-only
 * while still allowing these settings to apply (`readonly=1` rejects them).
 */
/**
 * Client request timeout for the runs-list pool, forced above the server-side `max_execution_time`
 * so the server cap is what stops a slow query and the client stays connected to receive that
 * error. If the client timed out first, it would abort while ClickHouse kept executing, which is
 * the abandoned-query behaviour this pool is trying to prevent.
 */
function getRunsListRequestTimeoutMs() {
  return Math.max(
    env.RUNS_LIST_CLICKHOUSE_REQUEST_TIMEOUT_MS,
    (env.RUNS_LIST_CLICKHOUSE_MAX_EXECUTION_TIME + 5) * 1000
  );
}

function getRunsListClickhouseSettings(): ClickHouseSettings {
  const settings: ClickHouseSettings = {
    max_execution_time: env.RUNS_LIST_CLICKHOUSE_MAX_EXECUTION_TIME,
    timeout_before_checking_execution_speed: 0,
    max_threads: env.RUNS_LIST_CLICKHOUSE_MAX_THREADS,
    max_memory_usage: env.RUNS_LIST_CLICKHOUSE_MAX_MEMORY_USAGE.toString(),
  };

  if (env.RUNS_LIST_CLICKHOUSE_READONLY !== "0") {
    settings.readonly = env.RUNS_LIST_CLICKHOUSE_READONLY;
  }

  return settings;
}

/** Runs list reads — dashboard + API (`RUNS_LIST_CLICKHOUSE_URL`);
 *  falls back to the default client if unset. */
const defaultRunsListClickhouseClient = singleton(
  "runsListClickhouseClient",
  initializeRunsListClickhouseClient
);

function initializeRunsListClickhouseClient(): ClickHouse {
  if (!env.RUNS_LIST_CLICKHOUSE_URL) {
    return defaultClickhouseClient;
  }

  const url = new URL(env.RUNS_LIST_CLICKHOUSE_URL);
  url.searchParams.delete("secure");

  return new ClickHouse({
    url: url.toString(),
    name: "runs-list-clickhouse",
    keepAlive: {
      enabled: env.RUNS_LIST_CLICKHOUSE_KEEP_ALIVE_ENABLED === "1",
      idleSocketTtl: env.RUNS_LIST_CLICKHOUSE_KEEP_ALIVE_IDLE_SOCKET_TTL_MS,
    },
    logLevel: env.RUNS_LIST_CLICKHOUSE_LOG_LEVEL,
    compression: {
      request: env.RUNS_LIST_CLICKHOUSE_COMPRESSION_REQUEST === "1",
    },
    maxOpenConnections: env.RUNS_LIST_CLICKHOUSE_MAX_OPEN_CONNECTIONS,
    requestTimeoutMs: getRunsListRequestTimeoutMs(),
    clickhouseSettings: getRunsListClickhouseSettings(),
  });
}

/**
 * Queue metrics (`QUEUE_METRICS_CLICKHOUSE_URL`), a mixed read+write client: the ingestion
 * consumer inserts through it and every queue-metrics read goes through it. When the URL is
 * unset it reproduces the previous split exactly, writing to `CLICKHOUSE_URL` and reading from
 * the query pool, so the dedicated service is opt-in per deployment.
 */
const defaultQueueMetricsClickhouseClient = singleton(
  "queueMetricsClickhouseClient",
  initializeQueueMetricsClickhouseClient
);

function initializeQueueMetricsClickhouseClient(): ClickHouse {
  const dedicated = env.QUEUE_METRICS_CLICKHOUSE_URL;

  const writerUrl = new URL(dedicated ?? env.CLICKHOUSE_URL);
  writerUrl.searchParams.delete("secure");

  const readerUrl = new URL(
    env.QUEUE_METRICS_CLICKHOUSE_READER_URL ??
      dedicated ??
      env.QUERY_CLICKHOUSE_URL ??
      env.CLICKHOUSE_URL
  );
  readerUrl.searchParams.delete("secure");

  const commonConfig = {
    keepAlive: {
      enabled: env.QUEUE_METRICS_CLICKHOUSE_KEEP_ALIVE_ENABLED === "1",
      idleSocketTtl: env.QUEUE_METRICS_CLICKHOUSE_KEEP_ALIVE_IDLE_SOCKET_TTL_MS,
    },
    logLevel: env.QUEUE_METRICS_CLICKHOUSE_LOG_LEVEL,
    compression: {
      request: env.QUEUE_METRICS_CLICKHOUSE_COMPRESSION_REQUEST === "1",
    },
    maxOpenConnections: env.QUEUE_METRICS_CLICKHOUSE_MAX_OPEN_CONNECTIONS,
  };

  if (readerUrl.toString() !== writerUrl.toString()) {
    return new ClickHouse({
      ...commonConfig,
      writerName: "queue-metrics-writer",
      writerUrl: writerUrl.toString(),
      readerName: "queue-metrics-reader",
      readerUrl: readerUrl.toString(),
    });
  }

  return new ClickHouse({
    ...commonConfig,
    name: "queue-metrics-clickhouse",
    url: writerUrl.toString(),
  });
}

/** Task events (`EVENTS_CLICKHOUSE_URL`); not exported — accessed via factory. */
const defaultEventsClickhouseClient = singleton(
  "eventsClickhouseClient",
  initializeEventsClickhouseClient
);

function getEventsReaderClickhouseSettings(): ClickHouseSettings {
  return {
    ...(env.EVENTS_READER_CLICKHOUSE_MAX_EXECUTION_TIME && {
      max_execution_time: env.EVENTS_READER_CLICKHOUSE_MAX_EXECUTION_TIME,
    }),
    ...(env.EVENTS_READER_CLICKHOUSE_MAX_THREADS && {
      max_threads: env.EVENTS_READER_CLICKHOUSE_MAX_THREADS,
    }),
    ...(env.EVENTS_READER_CLICKHOUSE_MAX_MEMORY_USAGE && {
      max_memory_usage: env.EVENTS_READER_CLICKHOUSE_MAX_MEMORY_USAGE.toString(),
    }),
    ...(env.EVENTS_READER_CLICKHOUSE_READONLY && {
      readonly: env.EVENTS_READER_CLICKHOUSE_READONLY,
    }),
  };
}

function initializeEventsClickhouseClient(): ClickHouse {
  if (!env.EVENTS_CLICKHOUSE_URL) {
    throw new Error("EVENTS_CLICKHOUSE_URL is not set");
  }

  const writerUrl = new URL(env.EVENTS_CLICKHOUSE_URL);
  writerUrl.searchParams.delete("secure");

  const commonConfig = {
    keepAlive: {
      enabled: env.EVENTS_CLICKHOUSE_KEEP_ALIVE_ENABLED === "1",
      idleSocketTtl: env.EVENTS_CLICKHOUSE_KEEP_ALIVE_IDLE_SOCKET_TTL_MS,
    },
    logLevel: env.EVENTS_CLICKHOUSE_LOG_LEVEL,
    compression: {
      request: env.EVENTS_CLICKHOUSE_COMPRESSION_REQUEST === "1",
    },
    maxOpenConnections: env.EVENTS_CLICKHOUSE_MAX_OPEN_CONNECTIONS,
  };

  // Mixed read+write client: split reads to its own EVENTS_READER_CLICKHOUSE_URL (not the global reader) so inserts can never hit the replica.
  if (env.EVENTS_READER_CLICKHOUSE_URL) {
    const readerUrl = new URL(env.EVENTS_READER_CLICKHOUSE_URL);
    readerUrl.searchParams.delete("secure");

    if (readerUrl.toString() !== writerUrl.toString()) {
      return new ClickHouse({
        ...commonConfig,
        writerName: "task-events-writer",
        writerUrl: writerUrl.toString(),
        readerName: "task-events-reader",
        readerUrl: readerUrl.toString(),
        readerClickhouseSettings: getEventsReaderClickhouseSettings(),
        readerRequestTimeoutMs: env.EVENTS_READER_CLICKHOUSE_REQUEST_TIMEOUT_MS,
      });
    }
  }

  return new ClickHouse({
    ...commonConfig,
    name: "task-events",
    url: writerUrl.toString(),
  });
}

/**
 * Logs-search dual-write destination (`LOGS_SEARCH_WRITER_CLICKHOUSE_URL`). Shares storage with the
 * events warehouse; a separate service keeps the extra insert stream off the events writer.
 * Undefined when unset, in which case the dual writer uses the events client.
 */
const defaultLogsSearchClickhouseClient = singleton(
  "logsSearchClickhouseClient",
  initializeLogsSearchClickhouseClient
);

function initializeLogsSearchClickhouseClient(): ClickHouse | undefined {
  if (!env.LOGS_SEARCH_WRITER_CLICKHOUSE_URL) {
    return undefined;
  }

  const url = new URL(env.LOGS_SEARCH_WRITER_CLICKHOUSE_URL);
  url.searchParams.delete("secure");

  return new ClickHouse({
    name: "logs-search-writer",
    url: url.toString(),
    keepAlive: {
      enabled: env.EVENTS_CLICKHOUSE_KEEP_ALIVE_ENABLED === "1",
      idleSocketTtl: env.EVENTS_CLICKHOUSE_KEEP_ALIVE_IDLE_SOCKET_TTL_MS,
    },
    logLevel: env.EVENTS_CLICKHOUSE_LOG_LEVEL,
    compression: {
      request: env.EVENTS_CLICKHOUSE_COMPRESSION_REQUEST === "1",
    },
    maxOpenConnections: env.LOGS_SEARCH_DUAL_WRITE_MAX_CONCURRENCY,
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Cache keys hash the whole URL so a credential, port or database change yields a new client. */
function hashUrl(url: string): string {
  return createHash("sha256").update(url).digest("hex");
}

export type ClientType =
  | "standard"
  | "events"
  | "replication"
  | "sessions_replication"
  | "webhook_deliveries_replication"
  | "logs"
  | "query"
  | "admin"
  | "engine"
  | "realtime"
  | "runsList"
  | "queueMetrics";

/**
 * Client types whose data is written to a single shared warehouse by an org-less writer, so their
 * reads must always resolve to that same shared default client and must ignore any per-org
 * ClickHouse datastore override (a dedicated CH holds the schema but no rows for these). Add a
 * client type here to make it globally-routed. `queueMetrics` is written by the org-less ingestion
 * consumer (`getQueueMetricsClickhouseClient`); the replication/engine writer types are NOT here
 * because their consumers route writes per-org and so legitimately honor the override on both sides.
 */
const SHARED_WAREHOUSE_CLIENT_TYPES = new Set<ClientType>(["queueMetrics"]);

/** Cache key for everything built from a data store; changes when its primary or mirror URL does. */
function dataStoreCacheKey(dataStore: ParsedDataStore): string {
  const mirrorHash = dataStore.mirrorUrl ? hashUrl(dataStore.mirrorUrl) : "-";
  return `${hashUrl(dataStore.url)}:${mirrorHash}`;
}

function buildOrgClickhouseClient(dataStore: ParsedDataStore, clientType: ClientType): ClickHouse {
  const parsed = new URL(dataStore.url);
  parsed.searchParams.delete("secure");
  const name = `org-clickhouse-${clientType}`;
  let mirrorUrl: string | undefined;
  if (dataStore.mirrorUrl) {
    const mirror = new URL(dataStore.mirrorUrl);
    mirror.searchParams.delete("secure");
    mirrorUrl = mirror.toString();
  }

  switch (clientType) {
    case "events":
      return new ClickHouse({
        url: parsed.toString(),
        name,
        mirrorUrl,
        keepAlive: {
          enabled: env.EVENTS_CLICKHOUSE_KEEP_ALIVE_ENABLED === "1",
          idleSocketTtl: env.EVENTS_CLICKHOUSE_KEEP_ALIVE_IDLE_SOCKET_TTL_MS,
        },
        logLevel: env.EVENTS_CLICKHOUSE_LOG_LEVEL,
        compression: {
          request: env.EVENTS_CLICKHOUSE_COMPRESSION_REQUEST === "1",
        },
        maxOpenConnections: env.EVENTS_CLICKHOUSE_MAX_OPEN_CONNECTIONS,
      });
    case "replication":
      return new ClickHouse({
        url: parsed.toString(),
        name,
        mirrorUrl,
        keepAlive: {
          enabled: env.RUN_REPLICATION_KEEP_ALIVE_ENABLED === "1",
          idleSocketTtl: env.RUN_REPLICATION_KEEP_ALIVE_IDLE_SOCKET_TTL_MS,
        },
        logLevel: env.RUN_REPLICATION_CLICKHOUSE_LOG_LEVEL,
        compression: { request: true },
        maxOpenConnections: env.RUN_REPLICATION_MAX_OPEN_CONNECTIONS,
      });
    case "sessions_replication":
    // Webhook deliveries replication shares the sessions replication ClickHouse
    // client config (same infra, both replication writers).
    case "webhook_deliveries_replication":
      return new ClickHouse({
        url: parsed.toString(),
        name,
        mirrorUrl,
        keepAlive: {
          enabled: env.SESSION_REPLICATION_KEEP_ALIVE_ENABLED === "1",
          idleSocketTtl: env.SESSION_REPLICATION_KEEP_ALIVE_IDLE_SOCKET_TTL_MS,
        },
        logLevel: env.SESSION_REPLICATION_CLICKHOUSE_LOG_LEVEL,
        compression: { request: true },
        maxOpenConnections: env.SESSION_REPLICATION_MAX_OPEN_CONNECTIONS,
      });
    case "logs":
      return new ClickHouse({
        url: parsed.toString(),
        name,
        mirrorUrl,
        keepAlive: {
          enabled: env.CLICKHOUSE_KEEP_ALIVE_ENABLED === "1",
          idleSocketTtl: env.CLICKHOUSE_KEEP_ALIVE_IDLE_SOCKET_TTL_MS,
        },
        logLevel: env.CLICKHOUSE_LOG_LEVEL,
        compression: { request: true },
        maxOpenConnections: env.CLICKHOUSE_MAX_OPEN_CONNECTIONS,
        requestTimeoutMs: getLogsListRequestTimeoutMs(),
        clickhouseSettings: getLogsListClickhouseSettings(),
      });
    case "engine":
      return new ClickHouse({
        url: parsed.toString(),
        name,
        mirrorUrl,
        keepAlive: {
          enabled: env.RUN_ENGINE_CLICKHOUSE_KEEP_ALIVE_ENABLED === "1",
          idleSocketTtl: env.RUN_ENGINE_CLICKHOUSE_KEEP_ALIVE_IDLE_SOCKET_TTL_MS,
        },
        logLevel: env.RUN_ENGINE_CLICKHOUSE_LOG_LEVEL,
        compression: {
          request: env.RUN_ENGINE_CLICKHOUSE_COMPRESSION_REQUEST === "1",
        },
        maxOpenConnections: env.RUN_ENGINE_CLICKHOUSE_MAX_OPEN_CONNECTIONS,
      });
    case "queueMetrics":
      return new ClickHouse({
        url: parsed.toString(),
        name,
        mirrorUrl,
        keepAlive: {
          enabled: env.QUEUE_METRICS_CLICKHOUSE_KEEP_ALIVE_ENABLED === "1",
          idleSocketTtl: env.QUEUE_METRICS_CLICKHOUSE_KEEP_ALIVE_IDLE_SOCKET_TTL_MS,
        },
        logLevel: env.QUEUE_METRICS_CLICKHOUSE_LOG_LEVEL,
        compression: {
          request: env.QUEUE_METRICS_CLICKHOUSE_COMPRESSION_REQUEST === "1",
        },
        maxOpenConnections: env.QUEUE_METRICS_CLICKHOUSE_MAX_OPEN_CONNECTIONS,
      });
    case "realtime":
      return new ClickHouse({
        url: parsed.toString(),
        name,
        mirrorUrl,
        keepAlive: {
          enabled: env.REALTIME_BACKEND_NATIVE_CLICKHOUSE_KEEP_ALIVE_ENABLED === "1",
          idleSocketTtl: env.REALTIME_BACKEND_NATIVE_CLICKHOUSE_KEEP_ALIVE_IDLE_SOCKET_TTL_MS,
        },
        logLevel: env.REALTIME_BACKEND_NATIVE_CLICKHOUSE_LOG_LEVEL,
        compression: {
          request: env.REALTIME_BACKEND_NATIVE_CLICKHOUSE_COMPRESSION_REQUEST === "1",
        },
        maxOpenConnections: env.REALTIME_BACKEND_NATIVE_CLICKHOUSE_MAX_OPEN_CONNECTIONS,
      });
    case "runsList":
      return new ClickHouse({
        url: parsed.toString(),
        name,
        mirrorUrl,
        keepAlive: {
          enabled: env.RUNS_LIST_CLICKHOUSE_KEEP_ALIVE_ENABLED === "1",
          idleSocketTtl: env.RUNS_LIST_CLICKHOUSE_KEEP_ALIVE_IDLE_SOCKET_TTL_MS,
        },
        logLevel: env.RUNS_LIST_CLICKHOUSE_LOG_LEVEL,
        compression: {
          request: env.RUNS_LIST_CLICKHOUSE_COMPRESSION_REQUEST === "1",
        },
        maxOpenConnections: env.RUNS_LIST_CLICKHOUSE_MAX_OPEN_CONNECTIONS,
        requestTimeoutMs: getRunsListRequestTimeoutMs(),
        clickhouseSettings: getRunsListClickhouseSettings(),
      });
    case "standard":
    case "query":
    case "admin":
      return new ClickHouse({
        url: parsed.toString(),
        name,
        mirrorUrl,
        keepAlive: {
          enabled: env.CLICKHOUSE_KEEP_ALIVE_ENABLED === "1",
          idleSocketTtl: env.CLICKHOUSE_KEEP_ALIVE_IDLE_SOCKET_TTL_MS,
        },
        logLevel: env.CLICKHOUSE_LOG_LEVEL,
        compression: { request: true },
        maxOpenConnections: env.CLICKHOUSE_MAX_OPEN_CONNECTIONS,
      });
  }
}

// ---------------------------------------------------------------------------
// Factory class (injectable for testing)
// ---------------------------------------------------------------------------

export class ClickhouseFactory {
  /** ClickHouse clients keyed by data store (primary + mirror URL) + clientType. */
  private readonly _clientCache = new Map<string, ClickHouse>();
  /** Event repositories keyed by data store (stateful, must be reused). */
  private readonly _eventRepositoryCache = new Map<string, ClickhouseEventRepository>();

  constructor(
    private readonly _registry: OrganizationDataStoresRegistry,
    private readonly _v1RerouteEnabled: boolean = env.EVENT_REPOSITORY_V1_REROUTE_ENABLED
  ) {}

  async isReady(): Promise<boolean> {
    if (!this._registry.isLoaded) {
      await this._registry.isReady;
    }
    return true;
  }

  async getClickhouseForOrganization(
    organizationId: string,
    clientType: ClientType
  ): Promise<ClickHouse> {
    if (!this._registry.isLoaded) {
      await this._registry.isReady;
    }

    return this.getClickhouseForOrganizationSync(organizationId, clientType);
  }

  getClickhouseForOrganizationSync(organizationId: string, clientType: ClientType): ClickHouse {
    const dataStore = SHARED_WAREHOUSE_CLIENT_TYPES.has(clientType)
      ? null
      : this._registry.get(organizationId, "CLICKHOUSE");

    if (!dataStore) {
      switch (clientType) {
        case "standard":
          return defaultClickhouseClient;
        case "events":
          return defaultEventsClickhouseClient;
        case "replication":
          return defaultRunsReplicationClickhouseClient;
        case "sessions_replication":
          return defaultSessionsReplicationClickhouseClient;
        case "webhook_deliveries_replication":
          return defaultWebhookDeliveriesReplicationClickhouseClient;
        case "logs":
          return defaultLogsClickhouseClient;
        case "query":
          return defaultQueryClickhouseClient;
        case "admin":
          return defaultAdminClickhouseClient;
        case "engine":
          return defaultRunEngineClickhouseClient;
        case "realtime":
          return defaultRealtimeClickhouseClient;
        case "runsList":
          return defaultRunsListClickhouseClient;
        case "queueMetrics":
          return defaultQueueMetricsClickhouseClient;
      }
    }

    const cacheKey = `${dataStoreCacheKey(dataStore)}:${clientType}`;
    let client = this._clientCache.get(cacheKey);

    if (!client) {
      client = buildOrgClickhouseClient(dataStore, clientType);
      this._clientCache.set(cacheKey, client);
    }

    return client;
  }

  async getEventRepositoryForOrganization(
    store: string,
    organizationId: string
  ): Promise<{ key: string; repository: IEventRepository }> {
    if (!this._registry.isLoaded) {
      await this._registry.isReady;
    }

    return this.getEventRepositoryForOrganizationSync(store, organizationId);
  }

  getEventRepositoryForOrganizationSync(
    requestedStore: string,
    organizationId: string
  ): { key: string; repository: IEventRepository } {
    // Normalized before the cache key, so "clickhouse" and "clickhouse_v2" share one repository
    const store = effectiveEventStore(requestedStore, this._v1RerouteEnabled);
    const dataStore = this._registry.get(organizationId, "CLICKHOUSE");

    if (!dataStore) {
      const defaultKey = `default:events:${store}`;
      let defaultRepo = this._eventRepositoryCache.get(defaultKey);
      if (!defaultRepo) {
        const eventsClickhouse = getEventsClickhouseClient();
        defaultRepo = buildEventRepository(
          store,
          eventsClickhouse,
          defaultLogsSearchClickhouseClient
        );
        this._eventRepositoryCache.set(defaultKey, defaultRepo);
      }
      return { key: defaultKey, repository: defaultRepo };
    }

    const cacheKey = `${dataStoreCacheKey(dataStore)}:events:${store}`;
    let repository = this._eventRepositoryCache.get(cacheKey);

    if (!repository) {
      const client = this.getClickhouseForOrganizationSync(organizationId, "events");
      repository = buildEventRepository(store, client);
      this._eventRepositoryCache.set(cacheKey, repository);
    }

    return { key: cacheKey, repository: repository };
  }
}

/**
 * Get admin ClickHouse client for cross-organization queries.
 * Only use for admin tools and analytics that need to query across all orgs.
 */
export function getAdminClickhouse(): ClickHouse {
  return defaultAdminClickhouseClient;
}

/** Queue-metrics client for callers with no organization in scope (the ingestion consumer). */
export function getQueueMetricsClickhouseClient(): ClickHouse {
  return defaultQueueMetricsClickhouseClient;
}

// ---------------------------------------------------------------------------
// Private helpers
// ---------------------------------------------------------------------------

function getEventsClickhouseClient(): ClickHouse {
  return defaultEventsClickhouseClient;
}

const logsSearchDualWriteOrganizationIds = new Set(
  env.LOGS_SEARCH_DUAL_WRITE_ORGANIZATION_IDS.split(",")
    .map((organizationId) => organizationId.trim())
    .filter(Boolean)
);

function buildEventRepository(
  store: string,
  clickhouse: ClickHouse,
  logsSearchClickhouse?: ClickHouse
): ClickhouseEventRepository {
  switch (store) {
    case "clickhouse": {
      return new ClickhouseEventRepository({
        clickhouse,
        logsSearchClickhouse,
        batchSize: env.EVENTS_CLICKHOUSE_BATCH_SIZE,
        flushInterval: env.EVENTS_CLICKHOUSE_FLUSH_INTERVAL_MS,
        maximumTraceSummaryViewCount: clampToEmergencySpanCap(
          env.EVENTS_CLICKHOUSE_MAX_TRACE_SUMMARY_VIEW_COUNT
        ),
        maximumTraceDetailedSummaryViewCount: clampToEmergencySpanCap(
          env.EVENTS_CLICKHOUSE_MAX_TRACE_DETAILED_SUMMARY_VIEW_COUNT
        ),
        maximumLiveReloadingSetting: env.EVENTS_CLICKHOUSE_MAX_LIVE_RELOADING_SETTING,
        traceChunkSize: env.EVENTS_CLICKHOUSE_TRACE_CHUNK_SIZE,
        exportMaxExecutionTime: clickhouse.hasSeparateReader
          ? env.EVENTS_READER_CLICKHOUSE_EXPORT_MAX_EXECUTION_TIME
          : undefined,
        maximumTraceViewCount: env.EVENTS_CLICKHOUSE_MAX_TRACE_VIEW_COUNT,
        maximumErrorMatches: clampToEmergencySpanCap(DEFAULT_MAX_ERROR_MATCHES),
        maximumKeyRows: clampToEmergencySpanCap(DEFAULT_MAX_KEY_ROWS),
        insertStrategy: env.EVENTS_CLICKHOUSE_INSERT_STRATEGY,
        waitForAsyncInsert: env.EVENTS_CLICKHOUSE_WAIT_FOR_ASYNC_INSERT === "1",
        asyncInsertMaxDataSize: env.EVENTS_CLICKHOUSE_ASYNC_INSERT_MAX_DATA_SIZE,
        asyncInsertBusyTimeoutMs: env.EVENTS_CLICKHOUSE_ASYNC_INSERT_BUSY_TIMEOUT_MS,
        startTimeMaxAgeMs: env.EVENTS_CLICKHOUSE_START_TIME_MAX_AGE_MS,
        llmMetricsBatchSize: env.LLM_METRICS_BATCH_SIZE,
        llmMetricsFlushInterval: env.LLM_METRICS_FLUSH_INTERVAL_MS,
        llmMetricsMaxBatchSize: env.LLM_METRICS_MAX_BATCH_SIZE,
        llmMetricsMaxConcurrency: env.LLM_METRICS_MAX_CONCURRENCY,
        otlpMetricsBatchSize: env.METRICS_CLICKHOUSE_BATCH_SIZE,
        otlpMetricsFlushInterval: env.METRICS_CLICKHOUSE_FLUSH_INTERVAL_MS,
        otlpMetricsMaxConcurrency: env.METRICS_CLICKHOUSE_MAX_CONCURRENCY,
        logsSearchDualWriteActive: "off",
        logsSearchDualWriteOrganizationIds,
        logsSearchDualWriteMaxConcurrency: env.LOGS_SEARCH_DUAL_WRITE_MAX_CONCURRENCY,
        logsSearchDualWriteMaxPending: env.LOGS_SEARCH_DUAL_WRITE_MAX_PENDING,
        retentionDays: env.EVENTS_CLICKHOUSE_RETENTION_DAYS,
        version: "v1",
      });
    }
    case "clickhouse_v2": {
      return new ClickhouseEventRepository({
        clickhouse: clickhouse,
        logsSearchClickhouse,
        batchSize: env.EVENTS_CLICKHOUSE_BATCH_SIZE,
        flushInterval: env.EVENTS_CLICKHOUSE_FLUSH_INTERVAL_MS,
        maximumTraceSummaryViewCount: clampToEmergencySpanCap(
          env.EVENTS_CLICKHOUSE_MAX_TRACE_SUMMARY_VIEW_COUNT
        ),
        maximumTraceDetailedSummaryViewCount: clampToEmergencySpanCap(
          env.EVENTS_CLICKHOUSE_MAX_TRACE_DETAILED_SUMMARY_VIEW_COUNT
        ),
        maximumLiveReloadingSetting: env.EVENTS_CLICKHOUSE_MAX_LIVE_RELOADING_SETTING,
        traceChunkSize: env.EVENTS_CLICKHOUSE_TRACE_CHUNK_SIZE,
        exportMaxExecutionTime: clickhouse.hasSeparateReader
          ? env.EVENTS_READER_CLICKHOUSE_EXPORT_MAX_EXECUTION_TIME
          : undefined,
        maximumTraceViewCount: env.EVENTS_CLICKHOUSE_MAX_TRACE_VIEW_COUNT,
        maximumErrorMatches: clampToEmergencySpanCap(DEFAULT_MAX_ERROR_MATCHES),
        maximumKeyRows: clampToEmergencySpanCap(DEFAULT_MAX_KEY_ROWS),
        insertStrategy: env.EVENTS_CLICKHOUSE_INSERT_STRATEGY,
        waitForAsyncInsert: env.EVENTS_CLICKHOUSE_WAIT_FOR_ASYNC_INSERT === "1",
        asyncInsertMaxDataSize: env.EVENTS_CLICKHOUSE_ASYNC_INSERT_MAX_DATA_SIZE,
        asyncInsertBusyTimeoutMs: env.EVENTS_CLICKHOUSE_ASYNC_INSERT_BUSY_TIMEOUT_MS,
        startTimeMaxAgeMs: env.EVENTS_CLICKHOUSE_START_TIME_MAX_AGE_MS,
        llmMetricsBatchSize: env.LLM_METRICS_BATCH_SIZE,
        llmMetricsFlushInterval: env.LLM_METRICS_FLUSH_INTERVAL_MS,
        llmMetricsMaxBatchSize: env.LLM_METRICS_MAX_BATCH_SIZE,
        llmMetricsMaxConcurrency: env.LLM_METRICS_MAX_CONCURRENCY,
        otlpMetricsBatchSize: env.METRICS_CLICKHOUSE_BATCH_SIZE,
        otlpMetricsFlushInterval: env.METRICS_CLICKHOUSE_FLUSH_INTERVAL_MS,
        otlpMetricsMaxConcurrency: env.METRICS_CLICKHOUSE_MAX_CONCURRENCY,
        logsSearchDualWriteActive: env.LOGS_SEARCH_DUAL_WRITE_ACTIVE,
        logsSearchInsertAsync: env.LOGS_SEARCH_INSERT_ASYNC,
        logsSearchDualWriteOrganizationIds,
        logsSearchDualWriteMaxConcurrency: env.LOGS_SEARCH_DUAL_WRITE_MAX_CONCURRENCY,
        logsSearchDualWriteMaxPending: env.LOGS_SEARCH_DUAL_WRITE_MAX_PENDING,
        retentionDays: env.EVENTS_CLICKHOUSE_RETENTION_DAYS,
        version: "v2",
      });
    }
    default: {
      throw new Error(`Unknown ClickHouse event repository store: ${store}`);
    }
  }
}
