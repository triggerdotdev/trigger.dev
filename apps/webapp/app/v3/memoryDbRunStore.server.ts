import type { RunStore } from "@internal/run-store";

/**
 * The process's MemoryDB run store, registered here by the active run record; `undefined` until
 * then. It returns the same object on every call. The `runStore` singleton passes it to
 * `buildRunStore` as its MemoryDB store, and the runs replication boot reads it.
 */
export function memoryDbRunStore(): RunStore | undefined {
  return undefined;
}
