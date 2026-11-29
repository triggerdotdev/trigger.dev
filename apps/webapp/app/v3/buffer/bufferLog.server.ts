import { logger } from "~/services/logger.server";

const QUIET_MS = 30_000;
const recent = new Map<string, { at: number; skipped: number }>();

/**
 * Logs `message` at most once per 30s, and the next line says how many it skipped. While the store
 * is down every consumer tick, lease renewal and ingest batch fails, several a second each, and a
 * line for each buries everything else. Keyed by message, which are fixed strings, or by `key` when
 * one message covers several subjects that each need a line (e.g. one per environment).
 */
export function logRepeated(
  level: "error" | "warn",
  message: string,
  fields: Record<string, unknown>,
  key: string = message
) {
  const now = Date.now();
  const last = recent.get(key);
  if (last && now - last.at < QUIET_MS) {
    last.skipped++;
    return;
  }
  logger[level](message, last?.skipped ? { ...fields, skipped: last.skipped } : fields);
  recent.set(key, { at: now, skipped: 0 });
}
