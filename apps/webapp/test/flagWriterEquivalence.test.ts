// Drives every writer of Organization.featureFlags and FeatureFlag through its real entry point,
// against a real Postgres, and pins the rows each one leaves. The snapshot file was written by the
// writers as they were before the flag write service existed, so a change in what any writer stores
// (keys, values, merge or replace, the computeOnly jsonb_set) fails here, with or without a flag
// rules plugin loaded, and whether or not its history write works. Times are masked.
import { boundedIn, $transaction as realTransaction } from "@trigger.dev/database";
import type { PrismaClient } from "@trigger.dev/database";
import { postgresTest } from "@internal/testcontainers";
import type { FeatureFlagChange, FeatureFlagRulesController } from "@trigger.dev/plugins";
import { afterEach, describe, expect, vi } from "vitest";

vi.setConfig({ testTimeout: 120_000 });

const db = vi.hoisted(() => ({ client: null as unknown as PrismaClient }));

vi.mock("~/db.server", () => {
  // Forwards to the current test's client, so defaults captured at import time still reach it.
  const client = new Proxy(
    {},
    {
      get(_target, prop) {
        const value = (db.client as any)[prop];
        return typeof value === "function" ? value.bind(db.client) : value;
      },
      has(_target, prop) {
        return prop in (db.client as any);
      },
    }
  );
  return { prisma: client, $replica: client, boundedIn, $transaction };
});

function $transaction(
  client: PrismaClient,
  nameOrFn: unknown,
  fnOrOptions?: unknown,
  options?: unknown
) {
  const fn = (typeof nameOrFn === "function" ? nameOrFn : fnOrOptions) as Parameters<
    typeof realTransaction
  >[1];
  const opts = (typeof nameOrFn === "function" ? fnOrOptions : options) as Parameters<
    typeof realTransaction
  >[3];
  return realTransaction(client, fn, () => {}, opts);
}

// The admin behind an impersonation, when a test sets one.
const session = vi.hoisted(() => ({ impersonatorUserId: undefined as string | undefined }));

vi.mock("~/services/session.server", () => ({
  requireUser: async () => ({ id: "user_admin", admin: true }),
  getImpersonatorUserId: async () => session.impersonatorUserId,
}));

vi.mock("~/services/personalAccessToken.server", () => ({
  requireAdminApiRequest: async () => ({ id: "user_admin", admin: true }),
}));

vi.mock("~/v3/runOpsMigration/controlPlaneResolver.server", () => ({
  controlPlaneResolver: { invalidateOrganization: () => {} },
}));

vi.mock("~/services/routeBuilders/dashboardBuilder", () => ({
  dashboardAction: (_options: unknown, handler: unknown) => handler,
  dashboardLoader: (_options: unknown, handler: unknown) => handler,
}));

import { action as globalPageAction } from "~/routes/admin.feature-flags";
import { action as globalV1Action } from "~/routes/admin.api.v1.feature-flags";
import { action as orgV1Action } from "~/routes/admin.api.v1.orgs.$organizationId.feature-flags";
import { action as orgV2Action } from "~/routes/admin.api.v2.orgs.$organizationId.feature-flags";
import { syncComputeOnlyFlag } from "~/v3/computeOnlyFlag.server";
import { makeSetFlag, makeSetMultipleFlags } from "~/v3/featureFlags.server";
import { setFeatureFlagRulesControllerForTests } from "~/v3/featureFlagRules.server";

const ORG_FIXTURES: Record<string, unknown> = {
  plain: { hasDocsPanel: true, notInCatalog: "kept", clickhouseFeedEnabled: "yes" },
  nullFlags: null,
  nonObject: ["not", "an", "object"],
  compute: { computeOnly: true, hasDocsPanel: false },
  untouched: { hasDocsPanel: true, bufferedTasks: true },
};

const GLOBAL_FIXTURES: Record<string, unknown> = {
  mollifierEnabled: true,
  runOpsMintKind: "cuid",
  defaultWorkerInstanceGroupId: "clwg000000000000000000000",
};

type Ctx = { prisma: PrismaClient; ids: Record<string, string> };

async function seed(prisma: PrismaClient): Promise<Ctx> {
  db.client = prisma;
  const ids: Record<string, string> = {};
  for (const [label, featureFlags] of Object.entries(ORG_FIXTURES)) {
    const org = await prisma.organization.create({
      data: { title: label, slug: `eq-${label.toLowerCase()}` },
    });
    if (featureFlags !== null) {
      await prisma.organization.update({
        where: { id: org.id },
        data: { featureFlags: featureFlags as never },
      });
    }
    ids[label] = org.id;
  }
  for (const [key, value] of Object.entries(GLOBAL_FIXTURES)) {
    await prisma.featureFlag.create({ data: { key, value: value as never } });
  }
  return { prisma, ids };
}

// Stamps carry the database clock, so they differ on every run.
function mask(value: unknown, ids: Record<string, string>): unknown {
  const labels = new Map(Object.entries(ids).map(([label, id]) => [id, `<org:${label}>`]));
  return JSON.parse(JSON.stringify(value ?? null), (_key, v) => {
    if (typeof v === "string") {
      if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v)) return "<time>";
      return labels.get(v) ?? v;
    }
    if (typeof v === "number" && v > 1e12) return "<ms>";
    return v;
  });
}

async function state(ctx: Ctx) {
  const orgs: Record<string, unknown> = {};
  for (const [label, id] of Object.entries(ctx.ids)) {
    const row = await ctx.prisma.organization.findFirst({
      where: { id },
      select: { featureFlags: true },
    });
    orgs[label] = row?.featureFlags ?? null;
  }
  const rows = await ctx.prisma.featureFlag.findMany({
    select: { key: true, value: true },
    orderBy: { key: "asc" },
  });
  return { orgs, globals: Object.fromEntries(rows.map((r) => [r.key, r.value])) };
}

function post(url: string, body: unknown) {
  return new Request(url, {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
}

async function respond(response: Response) {
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {}
  return { status: response.status, body };
}

const orgV1 = (ctx: Ctx, label: string, body: unknown) =>
  (orgV1Action as any)({
    request: post(
      `https://test.trigger.dev/admin/api/v1/orgs/${ctx.ids[label]}/feature-flags`,
      body
    ),
    params: { organizationId: ctx.ids[label] },
    context: {},
  }).then(respond);

const orgV2 = (ctx: Ctx, label: string, body: unknown) =>
  (orgV2Action as any)({
    request: post(
      `https://test.trigger.dev/admin/api/v2/orgs/${ctx.ids[label]}/feature-flags`,
      body
    ),
    params: { organizationId: ctx.ids[label] },
    context: {},
  }).then(respond);

const globalV1 = (body: unknown) =>
  (globalV1Action as any)({
    request: post("https://test.trigger.dev/admin/api/v1/feature-flags", body),
    params: {},
    context: {},
  }).then(respond);

const globalPage = (body: unknown) =>
  (globalPageAction as any)({
    request: post("http://localhost:3030/admin/feature-flags", body),
    params: {},
    context: {},
    user: { id: "user_admin", admin: true },
  }).then(respond);

function pluginRecording(recordChange: FeatureFlagRulesController["recordChange"]) {
  setFeatureFlagRulesControllerForTests({
    ready: async () => {},
    ruleValues: () => ({}),
    refreshGroups: async () => {},
    recordChange,
    adminPages: () => [],
    adminPage: async () => null,
    organizationAdminPanels: async () => [],
    handleAdminAction: async () => ({ ok: true }),
    stop: async () => {},
  });
}

const SNAPSHOT = "./__snapshots__/flagWriterEquivalence.json";

/** Runs every writer once, in order, and returns what each answered and the rows after it. */
async function runEveryWriter(prisma: PrismaClient) {
  const ctx = await seed(prisma);
  const trace: Array<{ step: string; result?: unknown; state: unknown }> = [];
  const record = async (step: string, result?: unknown) =>
    trace.push({ step, result: mask(result, ctx.ids), state: mask(await state(ctx), ctx.ids) });

  await record("seed");

  // Admin API v1: merge semantics, keeps unknown and invalid stored keys.
  await record(
    "v1 org merge",
    await orgV1(ctx, "plain", { hasDocsPanel: false, bufferedTasks: true })
  );
  await record("v1 org on null", await orgV1(ctx, "nullFlags", { hasDocsPanel: true }));
  await record("v1 org on non-object", await orgV1(ctx, "nonObject", { hasDocsPanel: true }));
  await record("v1 org graced flip", await orgV1(ctx, "plain", { runOpsMintKind: "runOpsId" }));
  await record("v1 org invalid", await orgV1(ctx, "plain", { snapshotStoreMode: "bad" }));

  // Admin API v2, which the back office dialog posts to: replace semantics.
  await record(
    "v2 org replace",
    await orgV2(ctx, "plain", { hasDocsPanel: true, clickhouseFeedEnabled: "yes" })
  );
  await record("v2 org clear", await orgV2(ctx, "compute", null));
  await record("v2 org empty", await orgV2(ctx, "nullFlags", {}));
  await record("v2 org invalid", await orgV2(ctx, "nonObject", { bufferedTasks: "nope" }));

  // Global writers.
  await record("v1 global merge", await globalV1({ hasDocsPanel: true, mollifierEnabled: false }));
  await record("v1 global graced flip", await globalV1({ runOpsMintKind: "runOpsId" }));
  await record(
    "global page replace",
    await globalPage({
      flags: { hasDocsPanel: false, runOpsMintKind: "runOpsId", alertsEnabled: true },
      unlockLockedFlags: false,
    })
  );
  await makeSetFlag(prisma)({ key: "bufferedTasks", value: true });
  await record("makeSetFlag");
  await record(
    "makeSetMultipleFlags",
    await makeSetMultipleFlags(prisma)({ hasDocsPanel: true, alertsEnabled: false })
  );

  // computeOnly: the caller's read of the flags is stale (from a replica).
  const staleCompute = { computeOnly: true, hasDocsPanel: false };
  await syncComputeOnlyFlag(prisma, ctx.ids.plain!, { allowed: true, placement: "microvm" }, {});
  await record("computeOnly set");
  await syncComputeOnlyFlag(prisma, ctx.ids.plain!, { allowed: true, placement: "microvm" });
  await record("computeOnly set again");
  await syncComputeOnlyFlag(prisma, ctx.ids.nonObject!, { allowed: true }, staleCompute);
  await record("computeOnly clear without the flag");
  await syncComputeOnlyFlag(prisma, ctx.ids.untouched!, { allowed: true }, { hasDocsPanel: true });
  await record("computeOnly plain deploy, no flag");

  return { ctx, json: JSON.stringify(trace, null, 2) + "\n" };
}

describe("what each flag writer stores", () => {
  afterEach(() => setFeatureFlagRulesControllerForTests(null));

  // Catches: a writer storing other keys, values or merge semantics than before the write service
  // (threat model T13), or its route answering differently.
  postgresTest(
    "without a plugin, every writer stores what it stored before",
    async ({ prisma }) => {
      const { json } = await runEveryWriter(prisma);
      await expect(json).toMatchFileSnapshot(SNAPSHOT);
    }
  );

  // Catches: loading the flag rules plugin changing what a writer stores, and a writer that
  // doesn't report its change, or reports it with the wrong before, after or who.
  postgresTest("with a plugin, the same rows, and each change is recorded", async ({ prisma }) => {
    const recorded: FeatureFlagChange[] = [];
    pluginRecording(async (change) => {
      recorded.push(change);
    });
    const { ctx, json } = await runEveryWriter(prisma);
    await expect(json).toMatchFileSnapshot(SNAPSHOT);
    await expect(JSON.stringify(mask(recorded, ctx.ids), null, 2) + "\n").toMatchFileSnapshot(
      "./__snapshots__/flagWriterChanges.json"
    );
    for (const change of recorded) expect(change.before).not.toEqual(change.after);
  });

  // Catches: a save made while an admin impersonates someone recorded under the impersonated user
  // instead of the admin behind it (the session user is the impersonated one).
  postgresTest("while impersonating, each change names the admin behind it", async ({ prisma }) => {
    const recorded: FeatureFlagChange[] = [];
    pluginRecording(async (change) => {
      recorded.push(change);
    });
    const ctx = await seed(prisma);
    // The admin routes check the real user behind the impersonation, so it must exist.
    await prisma.user.create({
      data: {
        id: "user_staff",
        email: "staff@example.test",
        authenticationMethod: "MAGIC_LINK",
        admin: true,
      },
    });
    session.impersonatorUserId = "user_staff";
    try {
      expect((await orgV2(ctx, "plain", { hasDocsPanel: false })).status).toBe(200);
      expect(
        (await globalPage({ flags: { hasDocsPanel: false }, unlockLockedFlags: false })).status
      ).toBe(200);
    } finally {
      session.impersonatorUserId = undefined;
    }
    expect(new Set(recorded.map((c) => c.kind))).toEqual(new Set(["override", "global"]));
    expect(new Set(recorded.map((c) => c.actorUserId))).toEqual(new Set(["user_staff"]));
  });

  // Catches: a failed history write failing the request or undoing the flag change (T8: the
  // change stands and the failure is logged).
  postgresTest("when recording fails, every change still stands", async ({ prisma }) => {
    let attempts = 0;
    pluginRecording(async () => {
      attempts++;
      throw new Error("history unavailable");
    });
    const { json } = await runEveryWriter(prisma);
    await expect(json).toMatchFileSnapshot(SNAPSHOT);
    expect(attempts).toBeGreaterThan(0);
  });

  // Catches: the computeOnly write turning into a read-modify-write of the whole column, which
  // would undo a change another writer made to a different key after this caller read the flags.
  postgresTest("computeOnly keeps a concurrent change to another key", async ({ prisma }) => {
    const ctx = await seed(prisma);
    const id = ctx.ids.compute!;
    const stale = { computeOnly: true, hasDocsPanel: false };
    await prisma.$executeRaw`
      UPDATE "Organization"
      SET "featureFlags" = "featureFlags" || '{"bufferedTasks": true}'::jsonb
      WHERE id = ${id}`;

    await syncComputeOnlyFlag(prisma, id, { allowed: true }, stale);
    expect((await state(ctx)).orgs.compute).toEqual({ hasDocsPanel: false, bufferedTasks: true });

    await prisma.$executeRaw`
      UPDATE "Organization"
      SET "featureFlags" = "featureFlags" || '{"hasDocsPanel": true}'::jsonb
      WHERE id = ${id}`;
    await syncComputeOnlyFlag(prisma, id, { allowed: true, placement: "microvm" }, {});
    expect((await state(ctx)).orgs.compute).toEqual({
      hasDocsPanel: true,
      bufferedTasks: true,
      computeOnly: true,
    });
  });
});
