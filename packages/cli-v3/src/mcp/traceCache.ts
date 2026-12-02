import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TRACE_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_ENTRIES = 20;

// Active runs need fresh traces.
const TERMINAL_STATUSES = new Set([
  "COMPLETED",
  "CANCELED",
  "FAILED",
  "CRASHED",
  "SYSTEM_FAILURE",
  "EXPIRED",
  "TIMED_OUT",
]);

export function createTraceCache(ttlMs = TRACE_CACHE_TTL_MS, maxEntries = MAX_ENTRIES) {
  const entries = new Map<string, { trace: string; expiresAt: number }>();

  const dropExpired = () => {
    const now = Date.now();
    for (const [runId, entry] of entries) {
      if (now >= entry.expiresAt) entries.delete(runId);
    }
  };

  return {
    read(runId: string): string | undefined {
      dropExpired();
      return entries.get(runId)?.trace;
    },
    store(runId: string, status: string, trace: string) {
      dropExpired();
      if (!TERMINAL_STATUSES.has(status)) return;
      entries.delete(runId);
      entries.set(runId, { trace, expiresAt: Date.now() + ttlMs });
      for (const oldest of entries.keys()) {
        if (entries.size <= maxEntries) break;
        entries.delete(oldest);
      }
    },
  };
}

/** Closes the shared temp dir older versions wrote traces to, if it is ours; its files stay. */
export function closeLegacyTraceDir(
  dir = path.join(os.tmpdir(), "trigger-mcp-traces"),
  { uid = process.getuid?.(), beforeUse = () => {} } = {}
) {
  if (uid === undefined) return;

  let fd: number | undefined;
  try {
    const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW } = fs.constants;
    fd = fs.openSync(dir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    if (fs.fstatSync(fd).uid !== uid) return;
    beforeUse();
    fs.fchmodSync(fd, 0o700);
  } catch {
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
