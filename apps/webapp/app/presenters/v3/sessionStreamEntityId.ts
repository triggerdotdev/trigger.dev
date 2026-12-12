export function parseSessionStreamEntityId(
  entityId: string,
  runFriendlyId?: string
): {
  sessionId: string;
  channel: string | undefined;
  io: "in" | "out";
} | null {
  const parts = entityId.split(":");
  if (parts.length < 3) {
    return null;
  }

  const io = parts.at(-1);
  const channel = parts.at(-2) ?? "";
  let sessionId = parts.slice(0, -2).join(":");

  if (io !== "out" && io !== "in") {
    return null;
  }

  // SessionInputChannel.once() prepends `${runId}:` to input-channel span entity IDs.
  if (io === "in" && runFriendlyId && sessionId.startsWith(`${runFriendlyId}:`)) {
    sessionId = sessionId.slice(runFriendlyId.length + 1);
  }

  if (!sessionId) {
    return null;
  }

  return {
    sessionId,
    channel: channel.length > 0 ? channel : undefined,
    io,
  };
}
