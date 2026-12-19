import type { Context, Exception } from "@opentelemetry/api";
import { globalErrorHandler } from "@opentelemetry/core";
import type { LogRecordProcessor, SdkLogRecord } from "@opentelemetry/sdk-logs";

/**
 * Runs a user-supplied log processor ahead of the Trigger.dev processors.
 *
 * The user processor can rewrite or remove attributes and the body, which is
 * how log content gets redacted before export to Trigger.dev's internal
 * /v1/logs endpoint or to external log exporters. Run context attributes are
 * added by TaskContextLogProcessor afterwards, so they cannot be stripped
 * here. A throwing processor is reported to the OTel error handler instead
 * of escaping into the logging call.
 */
export class UserLogProcessorWrapper implements LogRecordProcessor {
  constructor(private readonly _processor: LogRecordProcessor) {}

  onEmit(logRecord: SdkLogRecord, context?: Context): void {
    try {
      this._processor.onEmit(logRecord, context);
    } catch (error) {
      globalErrorHandler(error as Exception);
    }
  }

  forceFlush(): Promise<void> {
    return this._processor.forceFlush();
  }

  shutdown(): Promise<void> {
    return this._processor.shutdown();
  }
}
