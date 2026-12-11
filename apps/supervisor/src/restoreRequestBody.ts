import type {
  CheckpointServiceRestoreRequestBodyInput,
  DequeuedMessage,
} from "@trigger.dev/core/v3";

export function restoreRequestBody(
  message: DequeuedMessage,
  checkpoint: NonNullable<DequeuedMessage["checkpoint"]>
): CheckpointServiceRestoreRequestBodyInput {
  return { ...message, checkpoint, completedWaitpoints: [] };
}
