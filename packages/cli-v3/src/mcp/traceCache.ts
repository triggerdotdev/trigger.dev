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

// Older versions wrote `${runId}.txt` files here.
const LEGACY_TRACE_FILE = /^run_[a-z0-9]+\.txt$/;

function removeLegacyTraces(dir: string, fd: number, uid: number) {
  const opened = fs.fstatSync(fd);
  const isSameDir = () => {
    const current = fs.lstatSync(dir);
    return current.isDirectory() && current.dev === opened.dev && current.ino === opened.ino;
  };
  if (!isSameDir()) return;

  for (const name of fs.readdirSync(dir)) {
    if (!LEGACY_TRACE_FILE.test(name)) continue;
    try {
      const file = path.join(dir, name);
      const stat = fs.lstatSync(file);
      if (stat.isFile() && stat.uid === uid && isSameDir()) fs.unlinkSync(file);
    } catch {}
  }
}

/** Closes the shared temp dir older versions wrote traces to and removes their files, if it is ours. */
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
    removeLegacyTraces(dir, fd, uid);
  } catch {
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
