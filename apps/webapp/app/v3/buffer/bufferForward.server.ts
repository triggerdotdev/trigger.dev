import { itemBytes } from "./bufferItem.server";

/** Ingest's answer for one forwarded request: 202 when all its items are stored. */
export type IngestForwardResult = {
  status: number;
  error?: string;
  headers?: Record<string, string>;
};

type Pending<T> = { items: T[]; resolve: () => void; reject: (error: unknown) => void };

/**
 * Coalesces the items of concurrent buffer requests on one API server into one forward to ingest,
 * whose cost is per request rather than per item. A batch is sent `windowMs` after its first
 * request, or at once when it reaches `maxItems` or `maxBytes`. Each request resolves or fails with
 * its own result; a forward that fails as a whole fails every request in it (they retry, deduped
 * by request id). The only state is the batch being collected.
 */
export class IngestForwarder<T extends { data?: string }> {
  #batch: Pending<T>[] = [];
  #items = 0;
  #bytes = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly options: {
      windowMs: number;
      maxItems: number;
      maxBytes: number;
      /** Sends the requests as one forward; resolves with one result per request, in order. */
      send: (requests: { items: T[] }[]) => Promise<IngestForwardResult[]>;
      /** The error a request fails with when its result isn't 202. */
      toError: (result: IngestForwardResult) => unknown;
    }
  ) {}

  forward(items: T[]): Promise<void> {
    const bytes = items.reduce((total, item) => total + itemBytes(item), 0);
    if (
      this.#batch.length > 0 &&
      (this.#items + items.length > this.options.maxItems ||
        this.#bytes + bytes > this.options.maxBytes)
    ) {
      this.#flush();
    }

    return new Promise<void>((resolve, reject) => {
      this.#batch.push({ items, resolve, reject });
      this.#items += items.length;
      this.#bytes += bytes;
      if (this.#items >= this.options.maxItems || this.#bytes >= this.options.maxBytes) {
        this.#flush();
      } else {
        this.#timer ??= setTimeout(() => this.#flush(), this.options.windowMs);
      }
    });
  }

  #flush() {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const batch = this.#batch;
    this.#batch = [];
    this.#items = 0;
    this.#bytes = 0;
    if (batch.length > 0) void this.#send(batch);
  }

  async #send(batch: Pending<T>[]) {
    let results: IngestForwardResult[];
    try {
      results = await this.options.send(batch.map(({ items }) => ({ items })));
    } catch (error) {
      for (const request of batch) request.reject(error);
      return;
    }
    batch.forEach((request, index) => {
      const result = results[index] ?? { status: 503 };
      if (result.status === 202) request.resolve();
      else request.reject(this.options.toError(result));
    });
  }
}
