import { AsyncLocalStorage } from "node:async_hooks";
import type { QueryObserver } from "@internal/clickhouse";
import type { QueryConcurrencyLane, QueryConsumer } from "./queryService.server";

type QueryLabels = { consumer: QueryConsumer; lane: QueryConcurrencyLane };

const storage = new AsyncLocalStorage<QueryLabels>();

export function withQueryLabels<T>(labels: QueryLabels, fn: () => Promise<T>): Promise<T> {
  return storage.run(labels, fn);
}

/** Adds the query consumer and lane to the ClickHouse query metrics of another observer. */
export function withQueryLabelAttributes(observer: QueryObserver): QueryObserver {
  return {
    ...observer,
    metricAttributes() {
      const base = observer.metricAttributes?.();
      const labels = storage.getStore();
      if (!labels) return base;
      return { ...base, consumer: labels.consumer, concurrency_lane: labels.lane };
    },
  };
}
