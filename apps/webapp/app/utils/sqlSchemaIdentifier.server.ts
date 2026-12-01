import { Prisma } from "@trigger.dev/database";

function quotePostgresIdentifier(name: string) {
  return `"${name.replace(/"/g, '""')}"`;
}

export function sqlSchemaIdentifier(schema: string) {
  return Prisma.raw(quotePostgresIdentifier(schema));
}
