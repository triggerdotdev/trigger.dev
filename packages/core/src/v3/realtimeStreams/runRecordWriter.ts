import { AppendRecord, BatchTransform, Producer, S2 } from "@s2-dev/streamstore";

const LINGER_MS = 20;
const MAX_INFLIGHT_BYTES = 4 * 1024 * 1024;
/** S2 caps a record at 1 MiB including its headers. This leaves room for them. */
const RUN_RECORD_MAX_BYTES = 1024 * 1024 - 2048;

export class RunRecordTooLargeError extends Error {
  constructor() {
    super("The record is larger than one stream record can hold");
    this.name = "RunRecordTooLargeError";
  }
}

export type RunRecordWriterOptions = {
  /** Creates the stream, or returns it if it exists. Resolves to the headers for writing to it. */
  createStream: () => Promise<{ headers?: Record<string, string> }>;
  /** Called once, on the first record that could not be appended. */
  onFailure?: (error: unknown) => void;
};

/**
 * Appends single records to a run's output stream, in the order `write()` was called.
 *
 * `write()` resolves once the record is accepted for sending, so awaiting it applies backpressure.
 * `close()` resolves once every record written so far is durable; the next `write()` opens a new
 * connection. After a failed append, every later `write()` and `close()` rejects.
 */
export class RunRecordWriter {
  #producer?: Promise<Producer>;
  #tail: Promise<void> = Promise.resolve();
  #failure?: { error: unknown };
  #count = 0;
  readonly #prefix = crypto.randomUUID().slice(0, 8);

  constructor(private readonly options: RunRecordWriterOptions) {}

  /** Throws `RunRecordTooLargeError` synchronously when the record cannot fit. */
  write(record: unknown): Promise<void> {
    // The envelope that stream readers expect.
    const body = JSON.stringify({ data: record, id: `${this.#prefix}-${this.#count++}` });
    if (new TextEncoder().encode(body).byteLength > RUN_RECORD_MAX_BYTES) {
      throw new RunRecordTooLargeError();
    }
    const written = this.#tail.then(async () => {
      if (this.#failure) throw this.#failure.error;
      try {
        const ticket = await (await this.#open()).submit(AppendRecord.string({ body }));
        ticket.ack().catch((error) => this.#fail(error));
      } catch (error) {
        this.#fail(error);
        throw error;
      }
    });
    this.#tail = written.catch(() => {});
    return written;
  }

  async close(): Promise<void> {
    await this.#tail;
    const producer = this.#producer;
    this.#producer = undefined;
    try {
      await (await producer)?.close();
    } catch (error) {
      this.#fail(error);
    }
    if (this.#failure) throw this.#failure.error;
  }

  #fail(error: unknown) {
    if (this.#failure) return;
    this.#failure = { error };
    this.options.onFailure?.(error);
  }

  #open(): Promise<Producer> {
    this.#producer ??= (async () => {
      const { headers } = await this.options.createStream();
      const accessToken = headers?.["x-s2-access-token"];
      const basin = headers?.["x-s2-basin"];
      const streamName = headers?.["x-s2-stream-name"];
      if (!accessToken || !basin || !streamName) {
        throw new Error("Writing records to a run stream needs v2 realtime streams");
      }
      const endpoint = headers?.["x-s2-endpoint"];
      const s2 = new S2({
        accessToken,
        ...(endpoint ? { endpoints: { account: endpoint, basin: endpoint } } : {}),
      });
      const session = await s2
        .basin(basin)
        .stream(streamName)
        .appendSession({ maxInflightBytes: MAX_INFLIGHT_BYTES });
      const producer = new Producer(
        new BatchTransform({ lingerDurationMillis: LINGER_MS }),
        session
      );
      // Both queue an acknowledgement per append. Nothing here reads them, so discard them.
      void session.readable.pipeTo(new WritableStream()).catch(() => {});
      void producer.readable.pipeTo(new WritableStream()).catch(() => {});
      return producer;
    })();
    return this.#producer;
  }
}
