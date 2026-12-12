import type { ClickHouseSettings } from "@clickhouse/client";
export type { ClickHouseSettings };
import { ClickhouseClient } from "./client/client.js";
import type { ClickhouseReader, ClickhouseWriter } from "./client/types.js";
import { NoopClient } from "./client/noop.js";
import { MirroredClickhouseWriter } from "./client/mirroredWriter.js";
import {
  insertTaskRunsCompactArrays,
  insertRawTaskRunPayloadsCompactArrays,
  getTaskRunsQueryBuilder,
  getTaskActivityQueryBuilder,
  getCurrentRunningStats,
  getChildRunStatusCounts,
  getLatestReplays,
  getAverageDurations,
  getTaskUsageByOrganization,
  getTaskRunsCountQueryBuilder,
  getTaskRunTagsQueryBuilder,
  getPendingVersionIdsQueryBuilder,
  getTaskRunExistsQueryBuilder,
} from "./taskRuns.js";
import {
  getSpanDetailsQueryBuilder,
  getSpanDetailsQueryBuilderV2,
  getTraceDetailedSummaryQueryBuilder,
  getTraceDetailedSummaryQueryBuilderV2,
  getTraceEventsForExportQueryBuilder,
  getTraceEventsForExportQueryBuilderV2,
  getTraceSummaryQueryBuilder,
  getTraceSummaryQueryBuilderV2,
  getTraceChunkQueryBuilder,
  getTraceChunkQueryBuilderV2,
  insertTaskEvents,
  insertTaskEventsV2,
  getLogDetailQueryBuilderV2,
  getLogsSearchListQueryBuilder,
} from "./taskEvents.js";
import { insertTaskEventsSearchV2 } from "./taskEventsSearch.js";
import { insertMetrics } from "./metrics.js";
import { insertLlmMetrics } from "./llmMetrics.js";
import {
  insertQueueMetricsRaw,
  getQueueListMetricsSummary,
  getQueueDepthSparklines,
  getQueueRanking,
  getQueueRankingNames,
  getQueueRankingCount,
  getConcurrencyKeyRanking,
} from "./queueMetrics.js";
import {
  getSessionTagsQueryBuilder,
  getSessionsCountQueryBuilder,
  getSessionsQueryBuilder,
  insertSessionsCompactArrays,
} from "./sessions.js";
import {
  getWebhookDeliveriesQueryBuilder,
  getWebhookDeliveriesCountQueryBuilder,
  getWebhookDeliveriesGroupedCountQueryBuilder,
  insertWebhookDeliveriesCompactArrays,
} from "./webhookDeliveries.js";
import { insertWebhookEndpointsCompactArrays } from "./webhookEndpoints.js";
import {
  getGlobalModelMetrics,
  getGlobalModelComparison,
  getPopularModels,
} from "./llmModelAggregates.js";
import {
  getErrorGroups,
  getErrorInstances,
  getErrorGroupsListQueryBuilder,
  getErrorGroupLocationsQueryBuilder,
  getErrorHourlyOccurrences,
  getErrorOccurrencesListQueryBuilder,
  createErrorOccurrencesQueryBuilder,
  createErrorOccurrencesByVersionQueryBuilder,
  getErrorAffectedVersionsQueryBuilder,
  getOccurrenceCountSinceQueryBuilder,
  getActiveErrorsSinceQueryBuilder,
  getOccurrenceCountsSinceQueryBuilder,
} from "./errors.js";
export { msToClickHouseInterval } from "./intervals.js";
export {
  setQueryObserver,
  type QueryObservation,
  type QueryObserver,
} from "./client/queryObserver.js";
import { Logger, type LogLevel } from "@trigger.dev/core/logger";
import type { Meter } from "@internal/tracing";
import type { Agent as HttpAgent } from "http";
import type { Agent as HttpsAgent } from "https";

export type * from "./taskRuns.js";
export type * from "./taskEvents.js";
export {
  buildTraceChunkCursorPredicate,
  buildTraceChunkKeyPredicate,
  buildTraceStartTimeSortKeyPredicate,
  sliceTraceChunk,
  TRACE_CHUNK_ORDER_BY,
} from "./taskEvents.js";
export * from "./taskEventsSearch.js";
export type * from "./metrics.js";
export type * from "./llmMetrics.js";
export type * from "./queueMetrics.js";
export type * from "./llmModelAggregates.js";
export type * from "./errors.js";
export type * from "./sessions.js";
export type * from "./webhookDeliveries.js";
export type * from "./webhookEndpoints.js";
export type * from "./client/queryBuilder.js";

// Re-export column constants, indices, and type-safe accessors
export {
  TASK_RUN_COLUMNS,
  TASK_RUN_INDEX,
  PAYLOAD_COLUMNS,
  PAYLOAD_INDEX,
  getTaskRunField,
  getPayloadField,
  composeTaskRunVersion,
} from "./taskRuns.js";

export { SESSION_COLUMNS, SESSION_INDEX, getSessionField } from "./sessions.js";
export {
  WEBHOOK_DELIVERY_COLUMNS,
  WEBHOOK_DELIVERY_INDEX,
  getWebhookDeliveryField,
} from "./webhookDeliveries.js";

// TSQL query execution
export {
  executeTSQL,
  createTSQLExecutor,
  type ExecuteTSQLOptions,
  type TableSchema,
  type TSQLQueryResult,
  type TSQLQuerySuccess,
  type QueryStats,
  type FieldMappings,
  type FieldMappingResolver,
  type WhereClauseCondition,
} from "./client/tsql.js";
export type { ColumnFormatType, OutputColumnMetadata } from "@internal/tsql";

// Errors
export {
  QueryError,
  isClickhouseResourceLimitError,
  isInvalidQueryError,
  insertErrorServerText,
  insertErrorType,
} from "./client/errors.js";

export type ClickhouseCommonConfig = {
  keepAlive?: {
    enabled?: boolean;
    idleSocketTtl?: number;
  };
  httpAgent?: HttpAgent | HttpsAgent;
  clickhouseSettings?: ClickHouseSettings;
  logger?: Logger;
  meter?: Meter;
  logLevel?: LogLevel;
  compression?: {
    request?: boolean;
    response?: boolean;
  };
  maxOpenConnections?: number;
  requestTimeoutMs?: number;
  /** Every write that the primary accepts is also sent to this ClickHouse service, detached from the caller. Reads are unaffected. */
  mirrorUrl?: string;
};

export type ClickHouseConfig =
  | ({
      name?: string;
      url?: string;
      writerUrl?: never;
      readerUrl?: never;
      readerClickhouseSettings?: never;
      readerRequestTimeoutMs?: never;
    } & ClickhouseCommonConfig)
  | ({
      name?: never;
      url?: never;
      writerName?: string;
      writerUrl: string;
      readerName?: string;
      readerUrl: string;
      /** Applied to the reader only, on top of `clickhouseSettings`. */
      readerClickhouseSettings?: ClickHouseSettings;
      /** Reader-only override of `requestTimeoutMs`. */
      readerRequestTimeoutMs?: number;
    } & ClickhouseCommonConfig);

export class ClickHouse {
  public readonly reader: ClickhouseReader;
  public readonly writer: ClickhouseWriter;
  private readonly logger: Logger;
  private _splitClients: boolean;
  private _mirror?: ClickhouseClient;

  constructor(config: ClickHouseConfig) {
    this.logger = config.logger ?? new Logger("ClickHouse", config.logLevel ?? "debug");

    if (config.url) {
      const url = new URL(config.url);
      url.password = "redacted";

      this.logger.info("🏠 Initializing ClickHouse client with url", { url: url.toString() });

      const client = new ClickhouseClient({
        name: config.name ?? "clickhouse",
        url: config.url,
        clickhouseSettings: config.clickhouseSettings,
        logger: this.logger,
        meter: config.meter,
        logLevel: config.logLevel,
        keepAlive: config.keepAlive,
        httpAgent: config.httpAgent,
        maxOpenConnections: config.maxOpenConnections,
        requestTimeoutMs: config.requestTimeoutMs,
        compression: config.compression,
      });
      this.reader = client;
      this.writer = this.withMirror(client, config.name ?? "clickhouse", config);

      this._splitClients = false;
    } else if (config.writerUrl && config.readerUrl) {
      this.reader = new ClickhouseClient({
        name: config.readerName ?? "clickhouse-reader",
        url: config.readerUrl,
        clickhouseSettings: { ...config.clickhouseSettings, ...config.readerClickhouseSettings },
        logger: this.logger,
        meter: config.meter,
        logLevel: config.logLevel,
        keepAlive: config.keepAlive,
        httpAgent: config.httpAgent,
        maxOpenConnections: config.maxOpenConnections,
        requestTimeoutMs: config.readerRequestTimeoutMs ?? config.requestTimeoutMs,
        compression: config.compression,
      });
      const writer = new ClickhouseClient({
        name: config.writerName ?? "clickhouse-writer",
        url: config.writerUrl,
        clickhouseSettings: config.clickhouseSettings,
        logger: this.logger,
        meter: config.meter,
        logLevel: config.logLevel,
        keepAlive: config.keepAlive,
        httpAgent: config.httpAgent,
        maxOpenConnections: config.maxOpenConnections,
        requestTimeoutMs: config.requestTimeoutMs,
        compression: config.compression,
      });
      this.writer = this.withMirror(writer, config.writerName ?? "clickhouse-writer", config);

      this._splitClients = true;
    } else {
      this.reader = new NoopClient();
      this.writer = new NoopClient();

      this._splitClients = true;
    }
  }

  static fromEnv(): ClickHouse {
    if (
      typeof process.env.CLICKHOUSE_WRITER_URL === "string" &&
      typeof process.env.CLICKHOUSE_READER_URL === "string"
    ) {
      return new ClickHouse({
        writerUrl: process.env.CLICKHOUSE_WRITER_URL,
        readerUrl: process.env.CLICKHOUSE_READER_URL,
        writerName: process.env.CLICKHOUSE_WRITER_NAME,
        readerName: process.env.CLICKHOUSE_READER_NAME,
      });
    }

    return new ClickHouse({
      url: process.env.CLICKHOUSE_URL,
      name: process.env.CLICKHOUSE_NAME,
    });
  }

  private withMirror(
    writer: ClickhouseClient,
    name: string,
    config: ClickHouseConfig
  ): ClickhouseWriter {
    if (!config.mirrorUrl) return writer;

    this.logger.info("🪞 Mirroring ClickHouse writes to host", {
      host: new URL(config.mirrorUrl).host,
    });

    this._mirror = new ClickhouseClient({
      name: `${name}-mirror`,
      url: config.mirrorUrl,
      clickhouseSettings: config.clickhouseSettings,
      logger: this.logger,
      meter: config.meter,
      logLevel: config.logLevel,
      keepAlive: config.keepAlive,
      httpAgent: config.httpAgent,
      maxOpenConnections: config.maxOpenConnections,
      requestTimeoutMs: config.requestTimeoutMs,
      compression: config.compression,
    });
    return new MirroredClickhouseWriter(writer, this._mirror, this.logger);
  }

  /** True when reads and writes go to separate services. */
  get hasSeparateReader(): boolean {
    return this._splitClients;
  }

  async close() {
    const closing = [this.reader.close()];
    if (this._splitClients) closing.push(this.writer.close());
    else if (this._mirror) closing.push(this._mirror.close());
    await Promise.all(closing);
  }

  get taskRuns() {
    return {
      insertCompactArrays: insertTaskRunsCompactArrays(this.writer),
      insertPayloadsCompactArrays: insertRawTaskRunPayloadsCompactArrays(this.writer),
      queryBuilder: getTaskRunsQueryBuilder(this.reader),
      countQueryBuilder: getTaskRunsCountQueryBuilder(this.reader),
      existsQueryBuilder: getTaskRunExistsQueryBuilder(this.reader, { max_execution_time: 10 }),
      tagQueryBuilder: getTaskRunTagsQueryBuilder(this.reader),
      pendingVersionIdsQueryBuilder: getPendingVersionIdsQueryBuilder(this.reader),
      getTaskActivity: getTaskActivityQueryBuilder(this.reader),
      getCurrentRunningStats: getCurrentRunningStats(this.reader),
      getChildRunStatusCounts: getChildRunStatusCounts(this.reader),
      getLatestReplays: getLatestReplays(this.reader, { max_execution_time: 2 }),
      getAverageDurations: getAverageDurations(this.reader),
      getTaskUsageByOrganization: getTaskUsageByOrganization(this.reader),
    };
  }

  get taskEvents() {
    return {
      insert: insertTaskEvents(this.writer),
      traceSummaryQueryBuilder: getTraceSummaryQueryBuilder(this.reader),
      traceChunkQueryBuilder: getTraceChunkQueryBuilder(this.reader),
      traceDetailedSummaryQueryBuilder: getTraceDetailedSummaryQueryBuilder(this.reader),
      traceEventsForExportQueryBuilder: getTraceEventsForExportQueryBuilder(this.reader),
      spanDetailsQueryBuilder: getSpanDetailsQueryBuilder(this.reader),
    };
  }

  get metrics() {
    return {
      insert: insertMetrics(this.writer),
    };
  }

  get llmMetrics() {
    return {
      insert: insertLlmMetrics(this.writer),
    };
  }

  get queueMetrics() {
    return {
      insertRaw: insertQueueMetricsRaw(this.writer),
      listSummary: getQueueListMetricsSummary(this.reader),
      depthSparklines: getQueueDepthSparklines(this.reader),
      ranking: getQueueRanking(this.reader),
      rankingNames: getQueueRankingNames(this.reader),
      rankingCount: getQueueRankingCount(this.reader),
      concurrencyKeyRanking: getConcurrencyKeyRanking(this.reader),
    };
  }

  get llmModelAggregates() {
    return {
      globalMetrics: getGlobalModelMetrics(this.reader),
      comparison: getGlobalModelComparison(this.reader),
      popular: getPopularModels(this.reader),
    };
  }

  get sessions() {
    return {
      insertCompactArrays: insertSessionsCompactArrays(this.writer),
      queryBuilder: getSessionsQueryBuilder(this.reader),
      countQueryBuilder: getSessionsCountQueryBuilder(this.reader),
      tagQueryBuilder: getSessionTagsQueryBuilder(this.reader),
    };
  }

  get webhookDeliveries() {
    return {
      insertCompactArrays: insertWebhookDeliveriesCompactArrays(this.writer),
      queryBuilder: getWebhookDeliveriesQueryBuilder(this.reader),
      countQueryBuilder: getWebhookDeliveriesCountQueryBuilder(this.reader),
      groupedCountQueryBuilder: getWebhookDeliveriesGroupedCountQueryBuilder(this.reader),
    };
  }

  get webhookEndpoints() {
    return {
      insertCompactArrays: insertWebhookEndpointsCompactArrays(this.writer),
    };
  }

  get taskEventsV2() {
    return {
      insert: insertTaskEventsV2(this.writer),
      traceSummaryQueryBuilder: getTraceSummaryQueryBuilderV2(this.reader),
      traceChunkQueryBuilder: getTraceChunkQueryBuilderV2(this.reader),
      traceDetailedSummaryQueryBuilder: getTraceDetailedSummaryQueryBuilderV2(this.reader),
      traceEventsForExportQueryBuilder: getTraceEventsForExportQueryBuilderV2(this.reader),
      spanDetailsQueryBuilder: getSpanDetailsQueryBuilderV2(this.reader),
      logDetailQueryBuilder: getLogDetailQueryBuilderV2(this.reader),
    };
  }

  get taskEventsSearch() {
    return {
      insert: insertTaskEventsSearchV2(this.writer),
      logsListQueryBuilder: getLogsSearchListQueryBuilder(this.reader),
    };
  }

  get errors() {
    return {
      getGroups: getErrorGroups(this.reader),
      getInstances: getErrorInstances(this.reader),
      getHourlyOccurrences: getErrorHourlyOccurrences(this.reader),
      affectedVersionsQueryBuilder: getErrorAffectedVersionsQueryBuilder(this.reader),
      listQueryBuilder: getErrorGroupsListQueryBuilder(this.reader),
      locationsQueryBuilder: getErrorGroupLocationsQueryBuilder(this.reader, {
        max_execution_time: 10,
      }),
      occurrencesListQueryBuilder: getErrorOccurrencesListQueryBuilder(this.reader),
      createOccurrencesQueryBuilder: (intervalExpr: string) =>
        createErrorOccurrencesQueryBuilder(this.reader, intervalExpr),
      createOccurrencesByVersionQueryBuilder: (intervalExpr: string) =>
        createErrorOccurrencesByVersionQueryBuilder(this.reader, intervalExpr),
      occurrenceCountSinceQueryBuilder: getOccurrenceCountSinceQueryBuilder(this.reader),
      activeErrorsSinceQueryBuilder: getActiveErrorsSinceQueryBuilder(this.reader),
      occurrenceCountsSinceQueryBuilder: getOccurrenceCountsSinceQueryBuilder(this.reader),
    };
  }
}
