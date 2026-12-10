import { Client } from "pg";
import { expect } from "vitest";
import { heteroRunOpsPostgresTest, runArchivePostgresTest } from "./index.js";
import { getSharedRunOpsPostgres17, withClonedDatabase } from "./sharedPostgres.js";

// The dedicated subset (NEW/PG17) has run-ops tables (TaskRun) but NOT control-plane tables
// (Organization); the legacy side (PG14) keeps the full control-plane schema.
heteroRunOpsPostgresTest(
  "NEW (PG17) side has run-ops tables but NOT control-plane tables",
  async ({ prisma14, prisma17 }) => {
    // Cast regclass -> text: Prisma can't deserialize a bare `regclass` column.
    const regclass = async (
      p: { $queryRawUnsafe: (q: string) => Promise<unknown> },
      table: string
    ): Promise<string | null> => {
      const rows = (await p.$queryRawUnsafe(
        `SELECT to_regclass('"${table}"')::text AS t`
      )) as Array<{ t: string | null }>;
      return rows[0]?.t ?? null;
    };

    expect(await regclass(prisma14, "Organization")).not.toBeNull();
    expect(await regclass(prisma17, "TaskRun")).not.toBeNull();
    expect(await regclass(prisma17, "Organization")).toBeNull();
  },
  // Booting two PG containers and pushing two schemas on first run far exceeds vitest's 5s default.
  120_000
);

async function withClient<T>(uri: string, fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: uri });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/** Every column of a table, keyed by name, with each property the catalogue gives its shape. */
async function columnShapes(client: Client, table: string): Promise<Map<string, unknown>> {
  const { rows } = await client.query(
    `SELECT column_name, data_type, udt_name, is_nullable, column_default, character_maximum_length,
            numeric_precision, numeric_scale, datetime_precision, is_generated, generation_expression,
            is_identity, identity_generation
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1`,
    [table]
  );
  return new Map(rows.map(({ column_name, ...shape }) => [column_name as string, shape]));
}

type IndexShape = {
  columns: string[];
  // Every indoption bit per column: 1 is DESC, 2 is NULLS FIRST.
  options: number[];
  collations: string[];
  method: string;
  opclasses: string[];
  predicate: string | null;
  unique: boolean;
  primary: boolean;
};

async function indexShapes(client: Client, table: string): Promise<IndexShape[]> {
  const { rows } = await client.query<IndexShape>(
    `SELECT array(SELECT a.attname::text FROM unnest(i.indkey::int2[]) WITH ORDINALITY k(attnum, ord)
                    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
                   ORDER BY k.ord) AS columns,
            array(SELECT o.opt::int FROM unnest(i.indoption::int2[]) WITH ORDINALITY o(opt, ord)
                   ORDER BY o.ord) AS options,
            array(SELECT coalesce(co.collname::text, '') FROM unnest(i.indcollation::oid[]) WITH ORDINALITY k(oid, ord)
                    LEFT JOIN pg_collation co ON co.oid = k.oid
                   ORDER BY k.ord) AS collations,
            am.amname::text AS method,
            array(SELECT oc.opcname::text FROM unnest(i.indclass::oid[]) WITH ORDINALITY k(oid, ord)
                    JOIN pg_opclass oc ON oc.oid = k.oid
                   ORDER BY k.ord) AS opclasses,
            pg_get_expr(i.indpred, i.indrelid) AS predicate,
            i.indisunique AS unique,
            i.indisprimary AS primary
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
       JOIN pg_am am ON am.oid = c.relam
      WHERE i.indrelid = to_regclass($1)`,
    [`"public"."${table}"`]
  );
  return rows;
}

async function enumLabels(client: Client): Promise<Record<string, string[]>> {
  const { rows } = await client.query<{ name: string; labels: string[] }>(
    `SELECT t.typname::text AS name, array_agg(e.enumlabel::text ORDER BY e.enumsortorder) AS labels
       FROM pg_type t
       JOIN pg_namespace n ON n.oid = t.typnamespace
       JOIN pg_enum e ON e.enumtypid = t.oid
      WHERE n.nspname = 'public'
      GROUP BY t.typname`
  );
  return Object.fromEntries(rows.map((r) => [r.name, r.labels]));
}

const sortShapes = (shapes: IndexShape[]) => shapes.map((s) => JSON.stringify(s)).sort();

// Catches: an archive column whose name, type, nullability or default drifts from today's run
// column, a missing run column, or a default, identity or trigger on the two archive-only columns.
runArchivePostgresTest(
  "archive table has every run column under today's name and type, plus deleteAt and changeSequence",
  async ({ archiveUri }) => {
    const archive = await withClient(archiveUri, (c) => columnShapes(c, "TaskRunArchive"));
    let runOps = new Map<string, unknown>();
    await withClonedDatabase(getSharedRunOpsPostgres17(), "archiveCompare", async (runOpsUri) => {
      runOps = await withClient(runOpsUri, (c) => columnShapes(c, "TaskRun"));
    });

    expect(runOps.size).toBeGreaterThan(80);
    for (const [name, shape] of runOps) {
      expect(archive.get(name), `TaskRunArchive.${name}`).toEqual(shape);
    }
    const archiveOnly = [...archive.keys()].filter((name) => !runOps.has(name)).sort();
    expect(archiveOnly).toEqual(["changeSequence", "deleteAt"]);
    expect(archive.get("deleteAt")).toMatchObject({
      data_type: "timestamp without time zone",
      datetime_precision: 3,
      is_nullable: "NO",
      column_default: null,
      is_generated: "NEVER",
      is_identity: "NO",
    });
    expect(archive.get("changeSequence")).toMatchObject({
      data_type: "bigint",
      is_nullable: "NO",
      column_default: null,
      is_generated: "NEVER",
      generation_expression: null,
      is_identity: "NO",
    });

    const triggers = await withClient(archiveUri, (c) =>
      c.query(
        `SELECT tgname FROM pg_trigger
          WHERE tgrelid = to_regclass('"public"."TaskRunArchive"') AND NOT tgisinternal`
      )
    );
    expect(triggers.rows).toEqual([]);
  },
  120_000
);

// Catches: a default partition, a partition key other than deleteAt, lost replica identity, a
// foreign key, or an index that does not follow from today's run table by the partitioning rule
// (columns, order, every option bit, collation, method, operator class and predicate).
runArchivePostgresTest(
  "archive table is partitioned by range of deleteAt with no partition, full replica identity and today's indexes",
  async ({ archiveUri }) => {
    await withClient(archiveUri, async (client) => {
      const table = await client.query(
        `SELECT c.relkind, c.relreplident, p.partstrat, p.partdefid::int AS partdefid,
                array(SELECT a.attname::text FROM unnest(p.partattrs::int2[]) k(attnum)
                        JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum) AS partcols,
                (SELECT count(*)::int FROM pg_inherits WHERE inhparent = c.oid) AS partitions,
                (SELECT count(*)::int FROM pg_constraint WHERE conrelid = c.oid AND contype = 'f') AS fks
           FROM pg_class c JOIN pg_partitioned_table p ON p.partrelid = c.oid
          WHERE c.oid = to_regclass('"public"."TaskRunArchive"')`
      );
      expect(table.rows).toEqual([
        {
          relkind: "p",
          relreplident: "f",
          partstrat: "r",
          partdefid: 0,
          partcols: ["deleteAt"],
          partitions: 0,
          fks: 0,
        },
      ]);

      // Every not-null column without a default is given a value; the rest take their defaults.
      const required = await client.query<{ column_name: string; data_type: string }>(
        `SELECT column_name, data_type FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'TaskRunArchive'
            AND is_nullable = 'NO' AND column_default IS NULL`
      );
      const valueFor: Record<string, string> = {
        text: "'x'",
        "timestamp without time zone": "now()",
        bigint: "1",
      };
      const columns = required.rows.map((r) => `"${r.column_name}"`).join(", ");
      const values = required.rows
        .map((r) => {
          const value = valueFor[r.data_type];
          if (!value) throw new Error(`no test value for ${r.column_name} (${r.data_type})`);
          return value;
        })
        .join(", ");
      await expect(
        client.query(`INSERT INTO "public"."TaskRunArchive" (${columns}) VALUES (${values})`)
      ).rejects.toMatchObject({ code: "23514", message: expect.stringMatching(/no partition/) });

      const archiveIndexes = await indexShapes(client, "TaskRunArchive");
      let runOpsIndexes: IndexShape[] = [];
      await withClonedDatabase(getSharedRunOpsPostgres17(), "archiveCompare", async (runOpsUri) => {
        runOpsIndexes = await withClient(runOpsUri, (c) => indexShapes(c, "TaskRun"));
      });
      expect(runOpsIndexes.length).toBeGreaterThan(10);

      // The rule partitioning forces: unique keys gain deleteAt, the idempotency-key key becomes a
      // plain index, the one-time-use token key goes, and every other index is kept as it is.
      const withDeleteAt = (shape: IndexShape): IndexShape => ({
        ...shape,
        columns: [...shape.columns, "deleteAt"],
        options: [...shape.options, 0],
        collations: [...shape.collations, ""],
        opclasses: [...shape.opclasses, "timestamp_ops"],
      });
      const expected = runOpsIndexes.flatMap((shape): IndexShape[] => {
        const key = shape.columns.join(",");
        if (shape.primary && key === "id") return [withDeleteAt(shape)];
        if (shape.unique && key === "friendlyId") return [withDeleteAt(shape)];
        if (shape.unique && key === "runtimeEnvironmentId,taskIdentifier,idempotencyKey") {
          return [{ ...shape, unique: false }];
        }
        if (shape.unique && key === "oneTimeUseToken") return [];
        return [shape];
      });
      expect(sortShapes(archiveIndexes)).toEqual(sortShapes(expected));
    });
  },
  120_000
);

// Catches: the archive migrations creating any other relation (table, sequence, view, composite
// type), enum type or routine, an enum whose values differ from today's, or the upsert function
// losing its owner's rights, its fixed search path or the revoke of execute from PUBLIC.
runArchivePostgresTest(
  "archive schema holds only TaskRunArchive, the three enum types its run columns use and the upsert function",
  async ({ archiveUri }) => {
    const { tables, enums, routines } = await withClient(archiveUri, async (client) => {
      const result = await client.query<{ relname: string }>(
        `SELECT c.relname::text AS relname FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind NOT IN ('i', 'I')`
      );
      const routines = await client.query(
        `SELECT p.proname::text AS name, pg_get_function_identity_arguments(p.oid) AS args,
                p.prokind::text AS kind, l.lanname::text AS language, p.provolatile::text AS volatility,
                p.prosecdef AS "securityDefiner", p.proconfig AS config,
                p.proowner = t.relowner AS "ownedByTableOwner", p.proacl IS NOT NULL AS "hasAcl",
                EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0) AS "publicEntry"
           FROM pg_proc p
           JOIN pg_namespace n ON n.oid = p.pronamespace
           JOIN pg_language l ON l.oid = p.prolang
           JOIN pg_class t ON t.oid = '"public"."TaskRunArchive"'::regclass
          WHERE n.nspname = 'public'`
      );
      return {
        tables: result.rows.map((r) => r.relname),
        enums: await enumLabels(client),
        routines: routines.rows,
      };
    });
    let runOpsEnums: Record<string, string[]> = {};
    await withClonedDatabase(getSharedRunOpsPostgres17(), "archiveCompare", async (runOpsUri) => {
      runOpsEnums = await withClient(runOpsUri, enumLabels);
    });

    expect(tables).toEqual(["TaskRunArchive"]);
    expect(routines).toEqual([
      {
        name: "archiveUpsert",
        args: "inputs jsonb, retention_ms bigint",
        kind: "f",
        language: "plpgsql",
        volatility: "v",
        securityDefiner: true,
        config: ["search_path=public, pg_temp"],
        ownedByTableOwner: true,
        hasAcl: true,
        publicEntry: false,
      },
    ]);
    expect(Object.keys(enums).sort()).toEqual([
      "RunEngineVersion",
      "RuntimeEnvironmentType",
      "TaskRunStatus",
    ]);
    for (const [name, labels] of Object.entries(enums)) {
      expect(labels, name).toEqual(runOpsEnums[name]);
    }
  },
  120_000
);
