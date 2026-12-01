import { Prisma } from "@trigger.dev/database";

/** `sqlDatabaseSchema` for tests that mock `~/db.server`: the containers use the public schema. */
export const testSqlDatabaseSchema = Prisma.sql([`public`]);
