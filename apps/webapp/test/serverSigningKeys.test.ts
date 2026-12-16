// Public JWTs and waitpoint callbacks signed with an environment's server keys instead of its root
// API key: minted through the real signer, with the real environment encryption and both host JWT
// verifiers, against a real Postgres.
import { postgresTest } from "@internal/testcontainers";
import { generateJWT } from "@trigger.dev/core/v3/jwt";
import type { MetricsV1Input } from "@internal/clickhouse";
import { singleton } from "~/utils/singleton";
import { expect, onTestFinished, vi } from "vitest";
import {
  createRuntimeEnvironment,
  createTestOrgProjectWithMember,
} from "./fixtures/environmentVariablesFixtures";

vi.setConfig({ testTimeout: 60_000 });

// The module singletons outlive a test's database, so they read through the current one.
const db = vi.hoisted(() => ({ client: null as any }));
vi.mock("~/db.server", async (original) => {
  const actual = await original<Record<string, unknown>>();
  const client = new Proxy(
    {},
    {
      get(_target, prop) {
        const value = db.client[prop];
        return typeof value === "function" ? value.bind(db.client) : value;
      },
    }
  );
  return {
    ...actual,
    prisma: client,
    $replica: client,
    $transaction: (_db: unknown, _name: string, fn: (tx: unknown) => Promise<unknown>) =>
      db.client.$transaction(fn),
  };
});

const observations: MetricsV1Input[] = [];

async function usageFor(environmentId: string) {
  const { createRootKeyUsageAggregator } = await import("~/services/rootKeyUsageAggregator.server");
  const usage = singleton("rootKeyUsage", () =>
    createRootKeyUsageAggregator({
      bucketSeconds: 300,
      maxEntries: 100,
      sink: (batch) => {
        observations.push(...batch);
      },
    })
  );
  return () => {
    usage.flush();
    return observations
      .filter((row) => row.environment_id === environmentId)
      .map((row) => row.metric_name);
  };
}

const ON = { featureFlags: { signWithoutRootKeys: true } };

async function setup(
  prisma: any,
  postgresContainer: { getConnectionUri(): string },
  { withKeys = true } = {}
) {
  db.client = prisma;
  const url = postgresContainer.getConnectionUri();
  vi.stubEnv("DATABASE_URL", url);
  vi.stubEnv("DIRECT_URL", url);
  vi.stubEnv("DATABASE_READ_REPLICA_URL", undefined);
  vi.stubEnv("ENVIRONMENT_ENCRYPTION_ENABLED", "true");
  vi.stubEnv("RBAC_FORCE_FALLBACK", "true");
  vi.stubEnv("RUN_TOKEN_ISSUER_URL", "https://internal-runs.example.com");
  onTestFinished(() => vi.unstubAllEnvs());

  const { organization, project } = await createTestOrgProjectWithMember(prisma);
  const row = await createRuntimeEnvironment(prisma, {
    projectId: project.id,
    organizationId: organization.id,
    type: "PRODUCTION",
  });
  const environment = { ...row, organization: ON };
  const usage = await usageFor(environment.id);
  if (withKeys) {
    const { createServerSigningKeys } = await import("~/services/serverSigningKeys.server");
    await createServerSigningKeys(environment.id, environment.projectId);
  }
  const { signPublicJwt } = await import("~/services/publicJwtSigning.server");
  const { publicTokenSubject } = await import("~/services/publicTokenSubject.server");
  const { validatePublicJwtKey } = await import("~/services/realtime/jwtAuth.server");
  const { authenticateBearerWithTelemetry } = await import("~/services/authTelemetry.server");

  const payload = { sub: publicTokenSubject(environment.id), pub: true, scopes: ["read:runs"] };
  const mint = (caller: Parameters<typeof signPublicJwt>[2]) =>
    signPublicJwt(environment, { payload, expirationTime: "1h" }, caller);
  const accepted = async (jwt: string) => {
    const routeBuilder = await authenticateBearerWithTelemetry(
      new Request("https://api.example.test/api/v1/runs", {
        headers: { Authorization: `Bearer ${jwt}` },
      }),
      { allowJWT: true }
    );
    return { routeBuilder: routeBuilder.ok, realtime: (await validatePublicJwtKey(jwt)).ok };
  };
  return { environment, payload, mint, accepted, organization, project, usage };
}

postgresTest(
  "new projects keep roots by default and later environments follow Production, not the current flag",
  async ({ prisma, postgresContainer }) => {
    await setup(prisma, postgresContainer);
    const { organization, project, user } = await createTestOrgProjectWithMember(prisma);
    const { createEnvironment } = await import("~/models/organization.server");
    const { UpsertBranchService } = await import("~/services/upsertBranch.server");
    const options = { organization, maximumConcurrencyLimit: 5, prismaClient: prisma };
    const existing = await createTestOrgProjectWithMember(prisma, { userId: user.id });
    const rooted = await createEnvironment({
      ...options,
      organization: existing.organization,
      project: existing.project,
      type: "PRODUCTION",
    });
    expect(rooted.apiKey).toBeTruthy();

    // An invite can provision Development after the project is visible but before Production exists.
    const dev = await createEnvironment({
      ...options,
      organization: { ...organization, featureFlags: { rootlessNewProjects: true } },
      project,
      type: "DEVELOPMENT",
      member: organization.members[0]!,
    });
    expect(dev.apiKey).toBeNull();
    for (const type of ["PRODUCTION", "PREVIEW"] as const) {
      const created = await createEnvironment({
        ...options,
        organization: {
          ...organization,
          featureFlags: { rootlessNewProjects: type === "PRODUCTION" },
        },
        project,
        type,
        isBranchableEnvironment: type === "PREVIEW",
      });
      expect(created.apiKey).toBeNull();
      const { serverSigningKeys } = await import("~/services/serverSigningKeys.server");
      await expect(serverSigningKeys(created)).resolves.toHaveProperty("kid");
    }
    const result = await new UpsertBranchService(prisma).call(
      { type: "userMembership", userId: user.id },
      { projectId: project.id, env: "preview", branchName: "rootless" }
    );
    expect(result).toMatchObject({ success: true, branch: { apiKey: null } });
  }
);

postgresTest(
  "member and plan provisioning finish signing setup after an interrupted rootless creation",
  async ({ prisma, postgresContainer }) => {
    const { organization, project } = await setup(prisma, postgresContainer);
    const { provisionMemberDevelopmentEnvironments } = await import("~/models/member.server");
    const { provisionOrgStagingEnvironments } =
      await import("~/v3/services/orgPlanProvisioning.server");
    const { serverSigningKeys } = await import("~/services/serverSigningKeys.server");
    const member = organization.members[0]!;
    const scope = { projectId: project.id, organizationId: organization.id };
    const dev = await createRuntimeEnvironment(prisma, {
      ...scope,
      type: "DEVELOPMENT",
      orgMemberId: member.id,
    });
    const staging = await createRuntimeEnvironment(prisma, { ...scope, type: "STAGING" });
    await createRuntimeEnvironment(prisma, { ...scope, type: "PREVIEW" });
    await prisma.runtimeEnvironment.updateMany({
      where: { id: { in: [dev.id, staging.id] } },
      data: { apiKey: null },
    });

    await provisionMemberDevelopmentEnvironments({
      source: "invite",
      member,
      organization,
      projects: [project],
      maximumConcurrencyLimit: 5,
    });
    await provisionOrgStagingEnvironments(organization.id, {
      prisma,
      createEnvironment: async () => {
        throw new Error("Environment already exists");
      },
      pushEnvLimit: async () => {},
    });

    await expect(serverSigningKeys(dev)).resolves.toHaveProperty("kid");
    await expect(serverSigningKeys(staging)).resolves.toHaveProperty("kid");
  }
);

postgresTest(
  "deleting a parent ends grace on its branches; deleting Production clears the entire project",
  async ({ prisma, postgresContainer }) => {
    const { organization, project, environment: prod } = await setup(prisma, postgresContainer);
    const { deleteRootApiKeys } = await import("~/models/deleteRootApiKeys.server");
    const { createServerSigningKeys } = await import("~/services/serverSigningKeys.server");
    const scope = { organizationId: organization.id, projectId: project.id };
    const userId = organization.members[0]!.userId;
    const preview = await createRuntimeEnvironment(prisma, { ...scope, type: "PREVIEW" });
    const branch = await createRuntimeEnvironment(prisma, { ...scope, type: "PREVIEW" });
    await prisma.runtimeEnvironment.update({
      where: { id: branch.id },
      data: { parentEnvironmentId: preview.id, archivedAt: new Date() },
    });
    const dev = await createRuntimeEnvironment(prisma, {
      ...scope,
      type: "DEVELOPMENT",
      orgMemberId: organization.members[0]!.id,
    });
    await prisma.revokedApiKey.createMany({
      data: [preview, branch].map((row) => ({
        runtimeEnvironmentId: row.id,
        apiKey: row.apiKey + "_old",
        expiresAt: new Date(Date.now() + 60_000),
      })),
    });
    const named = await prisma.apiKey.create({
      data: {
        name: "App",
        runtimeEnvironmentId: preview.id,
        lastFour: "test",
        keyHash: preview.id,
        createdByUserId: userId,
        scopes: ["read:runs"],
      },
    });
    await createServerSigningKeys(preview.id, project.id);
    await deleteRootApiKeys(preview, userId, prisma);
    expect(
      await prisma.revokedApiKey.count({
        where: { runtimeEnvironmentId: { in: [preview.id, branch.id] } },
      })
    ).toBe(0);
    const count = () =>
      prisma.runtimeEnvironment.count({ where: { projectId: project.id, apiKey: { not: null } } });
    expect(await count()).toBe(2);
    await expect(deleteRootApiKeys(prod, userId, prisma)).rejects.toThrow("Server signing keys");
    expect(await count()).toBe(2);
    await createServerSigningKeys(dev.id, project.id);
    await deleteRootApiKeys(prod, userId, prisma);
    expect(await count()).toBe(0);
    expect(await prisma.apiKey.findUnique({ where: { id: named.id } })).toMatchObject({
      revokedAt: null,
    });
    const { createEnvironment } = await import("~/models/organization.server");
    const staging = await createEnvironment({
      organization,
      project,
      type: "STAGING",
      maximumConcurrencyLimit: 5,
      prismaClient: prisma,
    });
    expect(staging.apiKey).toBeNull();
  }
);

function headerOf(jwt: string): { alg: string; kid?: string } {
  return JSON.parse(Buffer.from(jwt.split(".")[0]!, "base64url").toString());
}

const BOTH = { routeBuilder: true, realtime: true };
const NEITHER = { routeBuilder: false, realtime: false };

postgresTest(
  "a grace key used on a branch counts against its parent",
  async ({ prisma, postgresContainer }) => {
    const { organization, project } = await setup(prisma, postgresContainer);
    const { authenticateBearerWithTelemetry } = await import("~/services/authTelemetry.server");
    const scope = {
      projectId: project.id,
      organizationId: organization.id,
      type: "PREVIEW" as const,
    };
    const parent = await createRuntimeEnvironment(prisma, scope);
    const branch = await createRuntimeEnvironment(prisma, scope);
    const usage = await usageFor(parent.id);
    await prisma.runtimeEnvironment.update({
      where: { id: branch.id },
      data: { parentEnvironmentId: parent.id, branchName: "feature" },
    });
    const previous = await prisma.revokedApiKey.create({
      data: {
        runtimeEnvironmentId: parent.id,
        apiKey: "tr_preview_previous",
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const request = new Request("https://api.example.com", {
      headers: { Authorization: `Bearer ${previous.apiKey}`, "x-trigger-branch": "feature" },
    });
    const result = await authenticateBearerWithTelemetry(request, {});
    expect(result.ok && result.environment.id).toBe(branch.id);
    expect(usage()).toEqual(["unknown_origin"]);
  }
);

/** Catches: non-root callers still getting root-signed tokens, or the server key not verifying. */
postgresTest(
  "signs a PAT caller's token with the server key, and a root key caller's with the root key",
  async ({ prisma, postgresContainer }) => {
    const { mint, accepted, usage } = await setup(prisma, postgresContainer);

    const patToken = await mint({ type: "PAT" });
    expect(headerOf(patToken)).toMatchObject({ alg: "ES256" });
    expect(await accepted(patToken)).toEqual(BOTH);
    // The keys are created once.
    expect(headerOf(await mint({ type: "PAT" })).kid).toBe(headerOf(patToken).kid);

    expect(usage()).toEqual([]);
    const rootToken = await mint(undefined);
    expect(headerOf(rootToken)).toEqual({ alg: "HS256" });
    expect(usage()).toEqual(["jwt_signed"]);
    expect(await accepted(rootToken)).toEqual(BOTH);
    expect(usage()).toEqual(["jwt_signed", "jwt_verified"]);
  }
);

postgresTest(
  "without a root, server signatures still work and old root signatures fail",
  async ({ prisma, postgresContainer }) => {
    const { environment, mint, accepted, organization } = await setup(prisma, postgresContainer);
    const old = await mint(undefined);
    const { deleteRootApiKeys } = await import("~/models/deleteRootApiKeys.server");
    await deleteRootApiKeys(environment, organization.members[0]!.userId, prisma);
    environment.apiKey = null;

    expect(await accepted(old)).toEqual(NEITHER);
    expect(await accepted(await mint({ credentialKind: "additional_api_key" }))).toEqual(BOTH);
  }
);

/** Catches: an ES256 token naming the server key's `kid` accepted without that key's signature. */
postgresTest(
  "rejects an ES256 token with the server key's kid signed by another key",
  async ({ prisma, postgresContainer }) => {
    const { payload, mint, accepted } = await setup(prisma, postgresContainer);
    const { kid } = headerOf(await mint({ type: "PAT" }));

    const { generateKeyPair, SignJWT } = await import("jose");
    const { privateKey } = await generateKeyPair("ES256");
    const forged = await new SignJWT(payload)
      .setProtectedHeader({ alg: "ES256", kid })
      .setIssuer("https://id.trigger.dev")
      .setAudience("https://api.trigger.dev")
      .setExpirationTime("1h")
      .sign(privateKey);

    expect(await accepted(forged)).toEqual(NEITHER);
  }
);

/**
 * Catches: server-signed tokens depending on the root key. Rotating the root key with an immediate
 * revocation ends root-signed tokens and leaves server-signed ones working.
 */
postgresTest(
  "root key rotation ends root-signed tokens but not server-signed ones",
  async ({ prisma, postgresContainer }) => {
    const { environment, mint, accepted } = await setup(prisma, postgresContainer);
    const serverSigned = await mint({ type: "PAT" });
    const rootSigned = await mint(undefined);

    await prisma.runtimeEnvironment.update({
      where: { id: environment.id },
      data: { apiKey: `${environment.apiKey}_rotated` },
    });

    expect(await accepted(rootSigned)).toEqual(NEITHER);
    expect(await accepted(serverSigned)).toEqual(BOTH);
  }
);

/** Catches: replacing a leaked server key not ending the tokens it signed. */
postgresTest(
  "replacing the server keys ends the tokens they signed",
  async ({ prisma, postgresContainer }) => {
    const { environment, mint, accepted } = await setup(prisma, postgresContainer);
    const before = await mint({ type: "PAT" });

    await prisma.runtimeEnvironment.update({
      where: { id: environment.id },
      data: { publicJwtVerificationKey: { kty: "EC", crv: "P-256", kid: "replaced" } },
    });

    expect(await accepted(before)).toEqual(NEITHER);
  }
);

postgresTest(
  "distinguishes root callback signing and verification from server signatures and invalid URLs",
  async ({ prisma, postgresContainer }) => {
    const { environment, project, organization, usage } = await setup(prisma, postgresContainer);
    const {
      generateHttpCallbackUrl,
      httpCallbackKey,
      serverHttpCallbackKey,
      verifyHttpCallbackHash,
    } = await import("~/services/httpCallback.server");
    const { verifyWaitpointCallback } = await import("~/services/scopedWaitpointCallback.server");
    const { recordRootKeyDependency } = await import("~/services/rootKeyUsage.server");
    const waitpointId = "callback-test";
    const verify = (secret: string) => {
      const hash = generateHttpCallbackUrl(waitpointId, secret).split("/").at(-1)!;
      return verifyWaitpointCallback(
        { ...environment, project, organization },
        (key) => verifyHttpCallbackHash(waitpointId, hash, key),
        serverHttpCallbackKey,
        (env) => recordRootKeyDependency(env, "callback_verified")
      );
    };
    expect(await verify("wrong")).toBe(false);
    const key = await httpCallbackKey(environment, environment.apiKey);
    expect(key).not.toBe(environment.apiKey);
    expect(await serverHttpCallbackKey(environment)).toBe(key);
    expect(await verify(key)).toBe(true);
    expect(usage()).toEqual([]);

    const root = await httpCallbackKey(
      { ...environment, organization: { featureFlags: { signWithoutRootKeys: false } } },
      environment.apiKey
    );
    expect(usage()).toEqual(["callback_signed"]);
    expect(await verify(root)).toBe(true);
    expect(usage()).toEqual(["callback_signed", "callback_verified"]);
  }
);

/** Catches: a callback for an environment without keys failing instead of falling back to root keys. */
postgresTest(
  "verifies callbacks for an environment without keys against its root keys only",
  async ({ prisma, postgresContainer }) => {
    const { environment } = await setup(prisma, postgresContainer, { withKeys: false });
    const { serverHttpCallbackKey } = await import("~/services/httpCallback.server");

    expect(await serverHttpCallbackKey(environment)).toBeUndefined();
    const row = await prisma.runtimeEnvironment.findFirst({
      where: { id: environment.id },
      select: { serverSigningSecrets: true },
    });
    expect(row?.serverSigningSecrets).toBeNull();
  }
);

/** Catches: an unauthenticated forged token of any kind being accepted. */
postgresTest(
  "rejects a token signed with an unrelated key",
  async ({ prisma, postgresContainer }) => {
    const { payload, accepted } = await setup(prisma, postgresContainer);
    const forged = await generateJWT({ secretKey: "not-a-key", payload });
    expect(await accepted(forged)).toEqual(NEITHER);
  }
);

/**
 * Catches: a root-signed response token coming back server-signed when the scoped-key claim is
 * added, so rotating the root key no longer ends it.
 */
postgresTest(
  "adding the scoped-key claim keeps a token's signing family",
  async ({ prisma, postgresContainer }) => {
    const { environment, mint } = await setup(prisma, postgresContainer);
    const { withSourceApiKeyPublicToken } =
      await import("~/services/routeBuilders/apiBuilder.server");
    const subject = { type: "apiKey", apiKeyId: "key_1" } as any;
    const reSigned = async (token: string) => {
      const response = await withSourceApiKeyPublicToken(
        subject,
        new Request("https://api.example.test"),
        environment,
        new Response(null, { headers: { "x-trigger-jwt": token } })
      );
      return headerOf(response.headers.get("x-trigger-jwt")!).alg;
    };

    expect(await reSigned(await mint(undefined))).toBe("HS256");
    expect(await reSigned(await mint({ type: "PAT" }))).toBe("ES256");
  }
);

/**
 * Catches: revoking public access tokens leaving old server-signed tokens working, breaking new
 * ones, or changing the callback secret so outstanding callback URLs fail.
 */
postgresTest(
  "revoking public access tokens ends server-signed tokens and keeps callback URLs",
  async ({ prisma, postgresContainer }) => {
    const { environment, mint, accepted } = await setup(prisma, postgresContainer);
    const { rotatePublicJwtKey } = await import("~/services/serverSigningKeys.server");
    const { httpCallbackKey } = await import("~/services/httpCallback.server");
    const before = await mint({ type: "PAT" });
    const rootSigned = await mint(undefined);
    const callbackKey = await httpCallbackKey(environment, environment.apiKey);

    expect(await rotatePublicJwtKey(environment)).toBe(true);

    expect(await accepted(before)).toEqual(NEITHER);
    expect(await accepted(rootSigned)).toEqual(BOTH);
    const after = await mint({ type: "PAT" });
    expect(headerOf(after).kid).not.toBe(headerOf(before).kid);
    expect(await accepted(after)).toEqual(BOTH);
    expect(await httpCallbackKey(environment, environment.apiKey)).toBe(callbackKey);
  }
);

/**
 * Catches: a process that cached the keys before another one revoked them going on signing with the
 * revoked key, so the tokens it returns fail.
 */
postgresTest(
  "signing picks up keys revoked by another process within the check interval",
  async ({ prisma, postgresContainer }) => {
    const { environment, mint, accepted } = await setup(prisma, postgresContainer);
    const { rotatePublicJwtKey } = await import("~/services/serverSigningKeys.server");
    const before = await mint({ type: "PAT" });
    const cachedRow = await prisma.runtimeEnvironment.findFirstOrThrow({
      where: { id: environment.id },
      select: { serverSigningSecrets: true, publicJwtVerificationKey: true },
    });
    // Revoke, then put this process's cache back to the old keys, as if another process revoked.
    await rotatePublicJwtKey(environment);
    const revoked = await prisma.runtimeEnvironment.findFirstOrThrow({
      where: { id: environment.id },
      select: { serverSigningSecrets: true, publicJwtVerificationKey: true },
    });
    await prisma.runtimeEnvironment.update({
      where: { id: environment.id },
      data: cachedRow as any,
    });
    await mint({ type: "PAT" });
    await prisma.runtimeEnvironment.update({ where: { id: environment.id }, data: revoked as any });

    // Within the interval this process still holds the old key; past it, it reloads.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 31_000);
      const after = await mint({ type: "PAT" });
      expect(headerOf(after).kid).not.toBe(headerOf(before).kid);
      expect(await accepted(after)).toEqual(BOTH);
    } finally {
      vi.useRealTimers();
    }
  }
);

/**
 * Catches: a failing revocation check failing the signing too, so a trigger answers 500 after the
 * run was created.
 */
postgresTest(
  "keeps signing with cached keys when the revocation check fails",
  async ({ prisma, postgresContainer }) => {
    const { mint, accepted } = await setup(prisma, postgresContainer);
    const before = await mint({ type: "PAT" });
    const findFirst = vi
      .spyOn(db.client.runtimeEnvironment, "findFirst")
      .mockRejectedValue(new Error("replica unavailable"));

    vi.useFakeTimers({ toFake: ["Date"] });
    let after: string;
    try {
      vi.setSystemTime(Date.now() + 31_000);
      after = await mint({ type: "PAT" });
    } finally {
      vi.useRealTimers();
      findFirst.mockRestore();
    }

    expect(headerOf(after).kid).toBe(headerOf(before).kid);
    expect(await accepted(after)).toEqual(BOTH);
  }
);

/**
 * Catches: a request whose response needs the server keys creating its run or waitpoint before
 * finding the keys unavailable, so the caller gets a 500 without the id.
 */
postgresTest(
  "answers 503 before writing when the server keys can't be loaded",
  async ({ prisma, postgresContainer }) => {
    const { environment } = await setup(prisma, postgresContainer);
    const { ensureServerSigningKeys } = await import("~/services/publicJwtSigning.server");
    const reads = vi
      .spyOn(db.client.runtimeEnvironment, "findFirst")
      .mockRejectedValue(new Error("database unavailable"));
    let thrown: unknown;
    try {
      await ensureServerSigningKeys(environment, { type: "PAT" });
    } catch (error) {
      thrown = error;
    } finally {
      reads.mockRestore();
    }

    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(503);
    // A root key caller's response is root-signed, so it doesn't need the server keys.
    await expect(ensureServerSigningKeys(environment, undefined)).resolves.toBeUndefined();
  }
);

/**
 * Catches: removing a member leaving their development environments without keys (so signing and
 * the waitpoint dashboard fail), or keeping the old keys (so their tokens outlive them).
 */
postgresTest(
  "member removal replaces the server keys of the member's development environments",
  async ({ prisma }) => {
    db.client = prisma;
    vi.stubEnv("ENVIRONMENT_ENCRYPTION_ENABLED", "true");
    onTestFinished(() => vi.unstubAllEnvs());
    const { organization, project, orgMember } = await createTestOrgProjectWithMember(prisma);
    const environment = await createRuntimeEnvironment(prisma, {
      projectId: project.id,
      organizationId: organization.id,
      orgMemberId: orgMember.id,
      type: "DEVELOPMENT",
    });
    const { createServerSigningKeys } = await import("~/services/serverSigningKeys.server");
    await createServerSigningKeys(environment.id, project.id);
    const keysOf = () =>
      prisma.runtimeEnvironment.findUniqueOrThrow({
        where: { id: environment.id },
        select: { publicJwtVerificationKey: true },
      });
    const before = (await keysOf()).publicJwtVerificationKey as { kid: string };
    const { deleteOrgMember, prepareMemberRemovalKeys } =
      await import("~/models/deleteOrgMember.server");
    const member = { id: orgMember.id, organizationId: organization.id };

    const newKeys = await prepareMemberRemovalKeys(prisma, member, null);
    await prisma.$transaction((tx) => deleteOrgMember(tx, member, newKeys));

    const after = (await keysOf()).publicJwtVerificationKey as { kid: string } | null;
    expect(after?.kid).toBeDefined();
    expect(after?.kid).not.toBe(before.kid);
    const { serverSigningKeys } = await import("~/services/serverSigningKeys.server");
    await expect(serverSigningKeys(environment)).resolves.toMatchObject({ kid: after!.kid });
  }
);
