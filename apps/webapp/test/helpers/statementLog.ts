import { PrismaClient } from "@trigger.dev/database";

/**
 * A PrismaClient whose statements are recorded. `take()` waits until every statement sent so far has
 * arrived (query events come after the query returns), then returns and clears them, each as its
 * verb and the tables it names, sorted, with the connection pool's bare `SELECT 1` left out.
 */
export function statementLog(url: string) {
  const client = new PrismaClient({
    datasources: { db: { url } },
    log: [{ emit: "event", level: "query" }],
  });
  const statements: string[] = [];
  const markers = new Set<string>();
  client.$on("query", ({ query }) => {
    for (const marker of markers) {
      if (query.includes(marker)) {
        markers.delete(marker);
        return;
      }
    }
    if (query.trim() !== "SELECT 1") statements.push(query);
  });

  async function take(): Promise<string[]> {
    const marker = `statement_log_${Math.random().toString(36).slice(2)}`;
    markers.add(marker);
    await client.$queryRawUnsafe(`SELECT 1 AS "${marker}"`);
    for (let i = 0; i < 500 && markers.has(marker); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (markers.has(marker)) throw new Error("statement log did not settle");
    return statements.splice(0).map(shape).sort();
  }

  return { client, take };
}

// A table is quoted, or follows a schema qualifier quoted or not: "T", public."T", public.T, "public"."T".
const TABLE = /\b(?:FROM|JOIN|INTO|UPDATE)\s+(?:(?:"\w+"|\w+)\.)?(?:"(\w+)"|(?<=\.)(\w+))/gi;

function shape(query: string): string {
  const verb = query.trim().split(/\s+/)[0]!.toUpperCase();
  const tables = [...new Set([...query.matchAll(TABLE)].map((m) => m[1] ?? m[2]))];
  return `${verb} ${tables.join(",")}`;
}
