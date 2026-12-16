import { z } from "zod";

export const INPUT_STREAM_PREFIX = "$trigger.input:";

// Input and output streams share storage, but only the input route checks producer grants.
export const OutputStreamParams = z.object({
  runId: z.string(),
  target: z.enum(["self", "parent", "root"]),
  streamId: z.string().refine((id) => !id.startsWith(INPUT_STREAM_PREFIX), "Reserved stream name"),
});
