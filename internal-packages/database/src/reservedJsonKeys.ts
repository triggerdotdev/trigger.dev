/** Prisma reserves this key: an object holding it is read as raw query parameters, not as JSON. */
export const PRISMA_RAW_PARAMETERS_KEY = "__prismaRawParameters__";

export function reservedPrismaJsonKeyMessage(field: string): string {
  return `${field} can't contain the key "${PRISMA_RAW_PARAMETERS_KEY}"`;
}

/**
 * Whether a JSON value holds an object with the key Prisma reserves for raw query parameters,
 * at any depth. Such a value can't be stored as is in a Json column.
 */
export function hasReservedPrismaJsonKey(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;

  const stack: object[] = [value];

  while (stack.length > 0) {
    const node = stack.pop()!;

    if (Array.isArray(node)) {
      for (const item of node) {
        if (typeof item === "object" && item !== null) stack.push(item);
      }
      continue;
    }

    if (Object.hasOwn(node, PRISMA_RAW_PARAMETERS_KEY)) return true;

    for (const key in node) {
      if (!Object.hasOwn(node, key)) continue;
      const item = (node as Record<string, unknown>)[key];
      if (typeof item === "object" && item !== null) stack.push(item);
    }
  }

  return false;
}
