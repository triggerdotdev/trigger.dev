export type MemoryDbBehaviourGroup =
  | "parentAndChild"
  | "batchMembership"
  | "idempotencyKeyFields"
  | "delayAndRescheduling"
  | "debounce";

// The behaviour groups the MemoryDB run store does not serve yet; a trigger that needs one is refused, and the residency root decision reads the same list.
export const MEMORYDB_UNSUPPORTED_GROUPS: readonly MemoryDbBehaviourGroup[] = [
  "parentAndChild",
  "batchMembership",
  "idempotencyKeyFields",
  "delayAndRescheduling",
  "debounce",
];
