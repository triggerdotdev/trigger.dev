// A quarantined API key is one known to be leaked. Until its deadline it can still trigger tasks,
// so the owner can swap in a replacement without downtime, but it can't read environment
// variables, runs or anything else, and it can't mint tokens that outlive the quarantine.

import { generateJWT } from "@trigger.dev/core/v3/jwt";
import { createHash } from "node:crypto";
import { describe, expect, inject, it } from "vitest";
import { generateAdditionalApiKey } from "~/utils/apiKeys";
import { getTestServer } from "./helpers/sharedTestServer";
import { seedTestEnvironment } from "./helpers/seedTestEnvironment";
import { seedTestUser } from "./helpers/seedTestPAT";
import { seedTestRun } from "./helpers/seedTestRun";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Rotates the environment's root key, keeping the old one quarantined. */
async function seedQuarantinedRootKey() {
  const server = getTestServer();
  const seeded = await seedTestEnvironment(server.prisma);
  const currentKey = `tr_dev_quarantine_${Math.random().toString(36).slice(2)}`;

  await server.prisma.$transaction([
    server.prisma.revokedApiKey.create({
      data: {
        apiKey: seeded.apiKey,
        runtimeEnvironmentId: seeded.environment.id,
        expiresAt: new Date(Date.now() + DAY_MS),
        quarantinedAt: new Date(),
      },
    }),
    server.prisma.runtimeEnvironment.update({
      where: { id: seeded.environment.id },
      data: { apiKey: currentKey },
    }),
  ]);

  return { ...seeded, leakedKey: seeded.apiKey, currentKey };
}

async function seedQuarantinedAdditionalKey({
  scopes = ["admin"],
  quarantineExpiresAt = new Date(Date.now() + DAY_MS),
}: { scopes?: string[]; quarantineExpiresAt?: Date } = {}) {
  const server = getTestServer();
  const seeded = await seedTestEnvironment(server.prisma);
  const user = await seedTestUser(server.prisma);
  const leakedKey = generateAdditionalApiKey("DEVELOPMENT").apiKey;

  await server.prisma.apiKey.create({
    data: {
      name: "Leaked key",
      keyHash: createHash("sha256").update(leakedKey).digest("hex"),
      lastFour: leakedKey.slice(-4),
      runtimeEnvironmentId: seeded.environment.id,
      createdByUserId: user.id,
      scopes,
      quarantinedAt: new Date(),
      quarantineExpiresAt,
    },
  });

  return { ...seeded, leakedKey };
}

function request(path: string, key: string, init: RequestInit = {}) {
  return getTestServer().webapp.fetch(path, {
    ...init,
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      ...init.headers,
    },
  });
}

const trigger = (key: string, taskId = "test-task") =>
  request(`/api/v1/tasks/${taskId}/trigger`, key, {
    method: "POST",
    body: JSON.stringify({ payload: {} }),
  });

const DENIED = [401, 403];

/** Refused, and told what to do rather than why. */
async function expectQuarantineRefusal(res: Response) {
  expect(DENIED).toContain(res.status);
  expect(await res.text()).toMatch(
    /This API key can only trigger tasks until \d{4}-\d{2}-\d{2}T[\d:.]+Z\. See the security notice on your API keys page\./
  );
}

describe.each([
  { kind: "rotated root key", seed: seedQuarantinedRootKey },
  { kind: "additional key", seed: () => seedQuarantinedAdditionalKey() },
])("a quarantined $kind", ({ seed }) => {
  // Catches: a quarantine that breaks the owner's production triggers before the deadline.
  it("can still trigger tasks", async () => {
    const { leakedKey } = await seed();

    const res = await trigger(leakedKey);
    // Past auth, the handler may reject the task, which doesn't exist on a worker.
    expect(DENIED).not.toContain(res.status);
  });

  // Catches: the leaked key reading env vars, which hold the customer's other secrets.
  it("can't read env vars", async () => {
    const { project, leakedKey } = await seed();

    const res = await request(`/api/v1/projects/${project.externalRef}/envvars/dev`, leakedKey);
    await expectQuarantineRefusal(res);
  });

  // Catches: the env bootstrap route answering a quarantined key with the project's details.
  it("can't bootstrap the environment", async () => {
    const { project, leakedKey } = await seed();

    const res = await request(`/api/v1/projects/${project.externalRef}/dev`, leakedKey);
    await expectQuarantineRefusal(res);
  });

  // Catches: the leaked key reading run payloads and outputs.
  it("can't read runs", async () => {
    const { environment, project, leakedKey } = await seed();
    const { runFriendlyId } = await seedTestRun(getTestServer().prisma, {
      environmentId: environment.id,
      projectId: project.id,
    });

    const res = await request(`/api/v3/runs/${runFriendlyId}`, leakedKey);
    await expectQuarantineRefusal(res);
  });

  // Catches: the restriction being limited to routes the grace window already blocks.
  it("can't read deployments", async () => {
    const { leakedKey } = await seed();

    const res = await request("/api/v1/deployments/latest", leakedKey);
    await expectQuarantineRefusal(res);
  });

  // Catches: whoami and the claims route saying a quarantined key is invalid, which sends the
  // owner looking for a typo instead of the security notice.
  it("is told why on whoami and the jwt claims route", async () => {
    const { leakedKey } = await seed();

    await expectQuarantineRefusal(await request("/api/v1/whoami", leakedKey));
    await expectQuarantineRefusal(
      await request("/api/v1/auth/jwt/claims", leakedKey, { method: "POST" })
    );
  });

  // Catches: minting a public token that keeps working after the quarantine ends.
  it("can't mint public tokens", async () => {
    const { leakedKey } = await seed();

    const jwt = await request("/api/v1/auth/jwt", leakedKey, {
      method: "POST",
      body: JSON.stringify({ claims: { scopes: ["trigger:tasks"] } }),
    });
    await expectQuarantineRefusal(jwt);

    const publicToken = await request("/api/v1/auth/public-tokens", leakedKey, {
      method: "POST",
      body: JSON.stringify({ scopes: ["trigger:tasks"] }),
    });
    await expectQuarantineRefusal(publicToken);
  });
});

describe("quarantine boundaries", () => {
  // Catches: quarantine affecting the replacement root key.
  it("leaves the current root key with full access", async () => {
    const { project, currentKey } = await seedQuarantinedRootKey();

    const res = await request(`/api/v1/projects/${project.externalRef}/envvars/dev`, currentKey);
    expect(res.status).toBe(200);
  });

  // Catches: the leaked root key signing its own full-access public token offline.
  it("rejects public tokens signed with a quarantined root key", async () => {
    const { environment, project, leakedKey } = await seedQuarantinedRootKey();
    const { runFriendlyId } = await seedTestRun(getTestServer().prisma, {
      environmentId: environment.id,
      projectId: project.id,
    });
    const jwt = await generateJWT({
      secretKey: leakedKey,
      payload: { pub: true, sub: environment.id, scopes: ["read:all"] },
      expirationTime: "15m",
    });

    expect((await request(`/api/v3/runs/${runFriendlyId}`, jwt)).status).toBe(401);
  });

  // Catches: the token a quarantined key's trigger response carries downloading run outputs
  // through the legacy packet route, which accepts any public token.
  it("refuses packet downloads to a public token with no scopes", async () => {
    const { environment, currentKey } = await seedQuarantinedRootKey();
    const token = (scopes: string[]) =>
      generateJWT({
        secretKey: currentKey,
        payload: { pub: true, sub: environment.id, scopes },
        expirationTime: "15m",
      });

    const noScopes = await request("/api/v1/packets/run_abc-1/output.json", await token([]));
    expect(noScopes.status).toBe(403);

    // A scoped legacy token still gets past auth (the object store may then fail locally).
    const scoped = await request(
      "/api/v1/packets/run_abc-1/output.json",
      await token(["read:runs:run_abc"])
    );
    expect(DENIED).not.toContain(scoped.status);
  });

  // Catches: an additional key that keeps working after its quarantine deadline.
  it("rejects an additional key past its quarantine deadline", async () => {
    const { leakedKey } = await seedQuarantinedAdditionalKey({
      quarantineExpiresAt: new Date(Date.now() - 1000),
    });

    expect((await trigger(leakedKey)).status).toBe(401);
  });

  // Catches: a public token a scoped key minted before its leak was reported reading runs after
  // the quarantine. Tokens are signed with the root key, which the leak doesn't touch.
  it("ends public tokens the key minted before it was quarantined", async () => {
    const server = getTestServer();
    const { environment, project } = await seedTestEnvironment(server.prisma);
    const user = await seedTestUser(server.prisma);
    const { runFriendlyId } = await seedTestRun(server.prisma, {
      environmentId: environment.id,
      projectId: project.id,
    });
    const liveKey = async () => {
      const key = generateAdditionalApiKey("DEVELOPMENT").apiKey;
      const row = await server.prisma.apiKey.create({
        data: {
          name: "Scoped key",
          keyHash: createHash("sha256").update(key).digest("hex"),
          lastFour: key.slice(-4),
          runtimeEnvironmentId: environment.id,
          createdByUserId: user.id,
          scopes: ["read:runs"],
        },
      });
      return { key, id: row.id };
    };
    const mint = async (key: string) => {
      const publicToken = await request("/api/v1/auth/public-tokens", key, {
        method: "POST",
        body: JSON.stringify({ scopes: ["read:runs"], expirationTime: "30d" }),
      });
      const jwt = await request("/api/v1/auth/jwt", key, {
        method: "POST",
        body: JSON.stringify({ claims: { scopes: ["read:runs"] } }),
      });
      expect(publicToken.status).toBe(200);
      expect(jwt.status).toBe(200);
      return [(await publicToken.json()).token, (await jwt.json()).token] as string[];
    };

    // A live key's tokens read the run.
    const live = await liveKey();
    const tokens = await mint(live.key);
    for (const token of tokens) {
      expect((await request(`/api/v3/runs/${runFriendlyId}`, token)).status).toBe(200);
    }

    // The same tokens, on their very next use after the quarantine: the key is read every use.
    await server.prisma.apiKey.update({
      where: { id: live.id },
      data: { quarantinedAt: new Date(), quarantineExpiresAt: new Date(Date.now() + DAY_MS) },
    });
    for (const token of tokens) {
      expect((await request(`/api/v3/runs/${runFriendlyId}`, token)).status).toBe(401);
    }
  });

  // Catches: quarantine widening a scoped key to trigger every task.
  it("keeps a scoped key's own task restriction", async () => {
    const { leakedKey } = await seedQuarantinedAdditionalKey({
      scopes: ["trigger:tasks:test-task"],
    });

    expect(DENIED).not.toContain((await trigger(leakedKey, "test-task")).status);
    expect(DENIED).toContain((await trigger(leakedKey, "other-task")).status);
  });
});

describe("the compromised-credentials admin route", () => {
  const report = (body: unknown, secret = inject("billingServiceSecret")) =>
    getTestServer().webapp.fetch("/admin/api/v1/compromised-credentials", {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

  async function seedEnvironment(type: "PRODUCTION" | "STAGING" | "DEVELOPMENT") {
    const server = getTestServer();
    const seeded = await seedTestEnvironment(server.prisma);
    await server.prisma.runtimeEnvironment.update({
      where: { id: seeded.environment.id },
      data: { type },
    });
    return seeded;
  }

  async function currentApiKey(environmentId: string) {
    const env = await getTestServer().prisma.runtimeEnvironment.findUniqueOrThrow({
      where: { id: environmentId },
    });
    return env.apiKey;
  }

  // Catches: anyone but the billing service, such as a customer's own key, reporting keys.
  it("refuses credentials other than the billing service secret", async () => {
    const { environment, apiKey } = await seedEnvironment("PRODUCTION");

    const res = await report(
      { kind: "rootApiKey", environmentId: environment.id, apiKeySha256: sha256(apiKey) },
      apiKey
    );
    expect(res.status).toBe(401);
    expect(await currentApiKey(environment.id)).toBe(apiKey);
  });

  // Catches: a leaked production key either staying fully usable or breaking production outright.
  it("rotates a leaked production root key and quarantines the old one", async () => {
    const { environment, apiKey } = await seedEnvironment("PRODUCTION");

    const res = await report({
      kind: "rootApiKey",
      environmentId: environment.id,
      apiKeySha256: sha256(apiKey),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ outcome: "quarantined" });
    expect(await currentApiKey(environment.id)).not.toBe(apiKey);

    expect(DENIED).not.toContain((await trigger(apiKey)).status);
    expect(DENIED).toContain((await request("/api/v1/deployments/latest", apiKey)).status);
  });

  // Catches: staging getting a shorter quarantine than the 24 hours we told GitHub.
  it("quarantines a leaked staging root key for 24 hours", async () => {
    const { environment, apiKey } = await seedEnvironment("STAGING");

    const res = await report({
      kind: "rootApiKey",
      environmentId: environment.id,
      apiKeySha256: sha256(apiKey),
    });
    const body = await res.json();
    expect(body).toMatchObject({ outcome: "quarantined" });
    const remainingMs = new Date(body.quarantineExpiresAt).getTime() - Date.now();
    expect(Math.abs(remainingMs - DAY_MS)).toBeLessThan(60_000);
  });

  // Catches: development keys, which rarely back production traffic, lingering after a leak.
  it("revokes a leaked development root key", async () => {
    const { environment, apiKey } = await seedEnvironment("DEVELOPMENT");

    const res = await report({
      kind: "rootApiKey",
      environmentId: environment.id,
      apiKeySha256: sha256(apiKey),
    });
    expect(await res.json()).toMatchObject({ outcome: "revoked" });
    expect((await trigger(apiKey)).status).toBe(401);
  });

  // Catches: the same leak found in a second file ending the quarantine early.
  it("keeps a quarantined key's deadline when it is reported again", async () => {
    const { environment, apiKey } = await seedEnvironment("PRODUCTION");
    await report({
      kind: "rootApiKey",
      environmentId: environment.id,
      apiKeySha256: sha256(apiKey),
    });

    const again = await report({
      kind: "rootApiKey",
      environmentId: environment.id,
      apiKeySha256: sha256(apiKey),
    });
    expect(await again.json()).toMatchObject({ outcome: "quarantined" });
    expect(DENIED).not.toContain((await trigger(apiKey)).status);
  });

  // Catches: a leaked key staying fully usable because the owner rotated it before the report landed.
  it("quarantines the reported key when the owner already rotated it", async () => {
    const { environment, apiKey } = await seedEnvironment("PRODUCTION");
    const ownerKey = `tr_prod_owner_${Math.random().toString(36).slice(2)}`;
    await getTestServer().prisma.$transaction([
      getTestServer().prisma.revokedApiKey.create({
        data: {
          apiKey,
          runtimeEnvironmentId: environment.id,
          expiresAt: new Date(Date.now() + DAY_MS),
        },
      }),
      getTestServer().prisma.runtimeEnvironment.update({
        where: { id: environment.id },
        data: { apiKey: ownerKey },
      }),
    ]);

    const res = await report({
      kind: "rootApiKey",
      environmentId: environment.id,
      apiKeySha256: sha256(apiKey),
    });
    expect(await res.json()).toMatchObject({ outcome: "quarantined" });
    expect(await currentApiKey(environment.id)).toBe(ownerKey);
    expect(DENIED).not.toContain((await trigger(apiKey)).status);
    expect(DENIED).toContain((await request("/api/v1/deployments/latest", apiKey)).status);
  });

  // Catches: a report after the quarantine ended claiming the key is still quarantined.
  it("reports an additional key past its quarantine deadline as not current", async () => {
    const { leakedKey } = await seedQuarantinedAdditionalKey({
      quarantineExpiresAt: new Date(Date.now() - 1000),
    });
    const key = await getTestServer().prisma.apiKey.findFirstOrThrow({
      where: { keyHash: sha256(leakedKey) },
    });

    const res = await report({ kind: "apiKey", apiKeyId: key.id, tokenSha256: sha256(leakedKey) });
    expect(await res.json()).toEqual({ outcome: "not_current" });
  });

  // Catches: the billing secret alone containing any key, PAT or OAT by id, without the token.
  it("refuses an id whose token hash doesn't match", async () => {
    const { leakedKey } = await seedQuarantinedAdditionalKey({
      quarantineExpiresAt: new Date(Date.now() - 1000),
    });
    const key = await getTestServer().prisma.apiKey.findFirstOrThrow({
      where: { keyHash: sha256(leakedKey) },
    });
    const wrong = sha256("tr_dev_sk_not_this_key");

    for (const body of [
      { kind: "apiKey", apiKeyId: key.id, tokenSha256: wrong },
      {
        kind: "personalAccessToken",
        personalAccessTokenId: key.id,
        tokenSha256: sha256(leakedKey),
      },
      { kind: "organizationAccessToken", organizationAccessTokenId: key.id, tokenSha256: wrong },
    ]) {
      expect((await report(body)).status).toBe(404);
    }
    expect((await report({ kind: "apiKey", apiKeyId: key.id })).status).toBe(400);
  });

  // Catches: a late or repeated report rotating the replacement key the owner just switched to.
  it("leaves the environment alone when the reported key is no longer current", async () => {
    const { environment, apiKey } = await seedEnvironment("PRODUCTION");

    const res = await report({
      kind: "rootApiKey",
      environmentId: environment.id,
      apiKeySha256: sha256("tr_prod_some_other_key"),
    });
    expect(await res.json()).toMatchObject({ outcome: "not_current" });
    expect(await currentApiKey(environment.id)).toBe(apiKey);
  });
});
