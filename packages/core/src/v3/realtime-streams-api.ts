// Split module-level variable definition into separate files to allow
// tree-shaking on each api instance.
import { RealtimeStreamsAPI } from "./realtimeStreams/index.js";

export const realtimeStreams = RealtimeStreamsAPI.getInstance();

export * from "./realtimeStreams/types.js";
export { SessionStreamInstance } from "./realtimeStreams/sessionStreamInstance.js";
export type {
  SessionStreamInstanceOptions,
  InitializeSessionStreamResponseLike,
} from "./realtimeStreams/sessionStreamInstance.js";
export {
  trimSessionStream,
  writeSessionControlRecord,
  writeTurnCompleteRecord,
  writeUpgradeRequiredRecord,
} from "./realtimeStreams/sessionStreamOneshot.js";
export { RunRecordWriter, RunRecordTooLargeError } from "./realtimeStreams/runRecordWriter.js";
export type { RunRecordWriterOptions } from "./realtimeStreams/runRecordWriter.js";
