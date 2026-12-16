import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { postgresTest } from "@internal/testcontainers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { $transaction } from "~/db.server";
import { FEATURE_FLAG } from "~/v3/featureFlags";
import {
  deploymentPresets,
  pinnedImageReference,
  TEMPLATE_BUILD_RETRY,
  TEMPLATE_BUILD_RETRY_DELAY_MS,
  TEMPLATE_BUILD_RETRY_JOB,
  type TemplateBuilderConfig,
  TemplatePrebuildService,
  templateCreateRequest,
  templatePrebuildTelemetry,
  validTemplateKey,
  warmupCommandFromMetadata,
} from "./templatePrebuild.server";
import { createInMemoryMetrics } from "../../../test/utils/tracing";

vi.setConfig({ testTimeout: 60_000 });

const { enqueueOnce } = vi.hoisted(() => ({
  enqueueOnce: vi.fn(async (_options: unknown) => {}),
}));
vi.mock("~/v3/commonWorker.server", () => ({ commonWorker: { enqueueOnce } }));

const DIGEST = `sha256:${"a".repeat(64)}`;
const TEMPLATE_KEY = "0123456789abcdef".repeat(4);
const IMAGE = "registry.example.com/proj_abc:20260101.1.prod";

type Handler = (req: IncomingMessage, body: string, res: ServerResponse) => void;

/** A local stand-in for the template builder that records what it is sent. */
async function builder(handler: Handler) {
  const requests: { auth?: string; body: string }[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      requests.push({ auth: req.headers.authorization, body });
      handler(req, body, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function reply(status: number, body: unknown): Handler {
  return (_req, _body, res) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
}

function config(overrides: Partial<TemplateBuilderConfig> = {}): TemplateBuilderConfig {
  return {
    url: "http://127.0.0.1:1",
    token: "builder-token",
    timeoutMs: 5_000,
    presets: ["small-1x"],
    shadowRolloutPct: 0,
    rolloutMode: "shadow",
    mixedRuntimeWorkerGroups: [],
    ...overrides,
  };
}

async function createProject(
  prisma: any,
  options: { workloadType?: "CONTAINER" | "MICROVM"; orgFlags?: Record<string, unknown> } = {}
) {
  const slug = randomUUID();
  const org = await prisma.organization.create({
    data: { title: "Org", slug, featureFlags: options.orgFlags },
  });
  const group = options.workloadType
    ? await prisma.workerInstanceGroup.create({
        data: {
          name: `group-${slug}`,
          masterQueue: `queue-${slug}`,
          type: "MANAGED",
          workloadType: options.workloadType,
          token: { create: { tokenHash: `tok-${slug}` } },
        },
      })
    : undefined;
  return prisma.project.create({
    data: {
      name: `proj-${slug}`,
      slug: `proj-${slug}`,
      externalRef: `proj-${slug}`,
      organizationId: org.id,
      defaultWorkerGroupId: group?.id,
    },
  });
}

async function createDeployment(
  prisma: any,
  project: { id: string; organizationId: string },
  options: {
    status?: "DEPLOYING" | "DEPLOYED" | "CANCELED" | "FAILED";
    imageReference?: string;
    templateKey?: string;
    deployedAt?: Date;
  } = {}
) {
  const id = randomUUID();
  const environment = await prisma.runtimeEnvironment.create({
    data: {
      slug: "prod",
      type: "PRODUCTION",
      apiKey: id,
      pkApiKey: id,
      shortcode: id,
      projectId: project.id,
      organizationId: project.organizationId,
    },
  });
  return prisma.workerDeployment.create({
    data: {
      friendlyId: `deployment_${id}`,
      shortCode: id,
      contentHash: id,
      version: id,
      projectId: project.id,
      environmentId: environment.id,
      status: options.status ?? "DEPLOYING",
      imageReference: options.imageReference ?? IMAGE,
      templateKey: options.templateKey,
      deployedAt: options.deployedAt,
    },
  });
}

async function createWorker(
  prisma: any,
  deployment: { id: string; projectId: string; environmentId: string },
  tasks: { machineConfig: unknown; retryConfig: unknown }[]
) {
  const id = randomUUID();
  const worker = await prisma.backgroundWorker.create({
    data: {
      friendlyId: `worker_${id}`,
      contentHash: id,
      version: id,
      metadata: {},
      projectId: deployment.projectId,
      runtimeEnvironmentId: deployment.environmentId,
    },
  });
  for (const [index, task] of tasks.entries()) {
    await prisma.backgroundWorkerTask.create({
      data: {
        friendlyId: `task_${id}_${index}`,
        slug: `task-${index}`,
        filePath: "src/trigger/task.ts",
        exportName: `task${index}`,
        workerId: worker.id,
        projectId: deployment.projectId,
        runtimeEnvironmentId: deployment.environmentId,
        machineConfig: task.machineConfig ?? undefined,
        retryConfig: task.retryConfig ?? undefined,
      },
    });
  }
  return worker.id as string;
}

/** The fields every found deployment's result carries. */
function described(
  row: { friendlyId: string; shortCode: string },
  project: { externalRef: string }
) {
  return {
    friendlyId: row.friendlyId,
    shortCode: row.shortCode,
    projectRef: project.externalRef,
    environmentType: "PRODUCTION",
  };
}

async function storedTemplateKey(prisma: any, deploymentId: string) {
  const row = await prisma.workerDeployment.findFirst({
    where: { id: deploymentId },
    select: { templateKey: true },
  });
  return row?.templateKey;
}

describe("pinnedImageReference", () => {
  it("appends a valid digest", () => {
    expect(pinnedImageReference(IMAGE, DIGEST)).toBe(`${IMAGE}@${DIGEST}`);
  });

  it("keeps a reference already pinned by digest", () => {
    expect(pinnedImageReference(`${IMAGE}@${DIGEST}`, undefined)).toBe(`${IMAGE}@${DIGEST}`);
  });

  it("returns undefined without a valid digest", () => {
    expect(pinnedImageReference(IMAGE, undefined)).toBeUndefined();
    expect(pinnedImageReference(IMAGE, "sha256:nothex")).toBeUndefined();
  });
});

describe("deploymentPresets", () => {
  // Catches: a task's own machine or its OOM retry machine left out, so a run on it starts cold.
  it("collects each task's machine and OOM retry machine once", () => {
    expect(
      deploymentPresets([
        {
          machineConfig: { preset: "medium-1x" },
          retryConfig: { outOfMemory: { machine: "large-1x" } },
        },
        { machineConfig: { preset: "medium-1x" }, retryConfig: { maxAttempts: 3 } },
        {
          machineConfig: { preset: "medium-1x" },
          retryConfig: { outOfMemory: { machine: "huge" } },
        },
      ])
    ).toEqual(["medium-1x", "large-1x"]);
  });

  // Catches: a task with no machine left cold when the configured presets lack the default.
  it("counts an unset machine as the default machine", () => {
    expect(deploymentPresets([{ machineConfig: null, retryConfig: { maxAttempts: 2 } }])).toEqual([
      "small-1x",
    ]);
  });
});

describe("templateCreateRequest", () => {
  it("keeps the digest, sets no_snap and maps presets to cpus and memory_mb", () => {
    expect(
      templateCreateRequest(`${IMAGE}@${DIGEST}`, ["small-1x", "medium-1x"], "deployment_abc")
    ).toEqual({
      image: `${IMAGE}@${DIGEST}`,
      machine_configs: [
        { cpus: 0.5, memory_mb: 512 },
        { cpus: 1, memory_mb: 2048 },
      ],
      machines: [
        { name: "small-1x", cpu: "0.5", memory: "0.5G" },
        { name: "medium-1x", cpu: "1", memory: "2G" },
      ],
      no_snap: true,
      deployment_id: "deployment_abc",
    });
  });

  // Catches: no_snap still sent with deploy snapshots on, so the builder never builds the
  // deployment's warmed snapshot; or dropped with them off, which an older builder mishandles
  it("leaves no_snap off only with deploy snapshots", () => {
    expect(templateCreateRequest(IMAGE, ["small-1x"], "deployment_abc", undefined, true)).toEqual({
      image: IMAGE,
      machine_configs: [{ cpus: 0.5, memory_mb: 512 }],
      machines: [{ name: "small-1x", cpu: "0.5", memory: "0.5G" }],
      deployment_id: "deployment_abc",
    });
    expect(templateCreateRequest(IMAGE, ["small-1x"], "deployment_abc").no_snap).toBe(true);
  });

  it("sends each distinct shape and machine once", () => {
    const request = templateCreateRequest(IMAGE, ["small-1x", "small-1x"], "deployment_abc");
    expect(request.machine_configs).toEqual([{ cpus: 0.5, memory_mb: 512 }]);
    expect(request.machines).toEqual([{ name: "small-1x", cpu: "0.5", memory: "0.5G" }]);
  });
});

describe("warmupCommandFromMetadata", () => {
  // Catches: a stored value that is not an argv reaching the builder, which refuses the request
  it("returns only a non-empty argv of strings", () => {
    const command = ["node", "/app/worker.mjs", "--trigger-warmup", "/app"];
    expect(warmupCommandFromMetadata({ warmupCommand: command })).toEqual(command);
    expect(warmupCommandFromMetadata({ packageVersion: "4.0.0" })).toBeUndefined();
    expect(warmupCommandFromMetadata({ warmupCommand: "node /app/worker.mjs" })).toBeUndefined();
    expect(warmupCommandFromMetadata({ warmupCommand: [] })).toBeUndefined();
    expect(warmupCommandFromMetadata({ warmupCommand: ["node", 1] })).toBeUndefined();
    expect(warmupCommandFromMetadata(null)).toBeUndefined();
  });
});

describe("validTemplateKey", () => {
  it("accepts 64 lowercase hex characters", () => {
    expect(validTemplateKey(TEMPLATE_KEY)).toBe(TEMPLATE_KEY);
  });

  it("rejects anything else", () => {
    expect(validTemplateKey(undefined)).toBeUndefined();
    expect(validTemplateKey(TEMPLATE_KEY.toUpperCase())).toBeUndefined();
    expect(validTemplateKey(`sha256:${TEMPLATE_KEY}`)).toBeUndefined();
    expect(validTemplateKey(TEMPLATE_KEY.slice(1))).toBeUndefined();
    expect(validTemplateKey(42)).toBeUndefined();
  });
});

describe("resolveMode", () => {
  postgresTest("skips when no builder URL is set", async ({ prisma }) => {
    const project = await createProject(prisma, { workloadType: "MICROVM" });
    const service = new TemplatePrebuildService(prisma, config({ url: undefined }));
    expect(await service.resolveMode(project.id)).toEqual({ mode: "skip", reason: "no-builder" });
  });

  postgresTest("skips a missing project", async ({ prisma }) => {
    const service = new TemplatePrebuildService(prisma, config());
    expect(await service.resolveMode("missing")).toEqual({ mode: "skip", reason: "no-project" });
  });

  postgresTest("shadows a microVM project by default", async ({ prisma }) => {
    const project = await createProject(prisma, { workloadType: "MICROVM" });
    const service = new TemplatePrebuildService(prisma, config());
    expect(await service.resolveMode(project.id)).toEqual({
      mode: "shadow",
      reason: "microvm-native",
    });
  });

  postgresTest("waits when the org flag is on", async ({ prisma }) => {
    const project = await createProject(prisma, {
      workloadType: "MICROVM",
      orgFlags: { [FEATURE_FLAG.computeTemplatePrebuildWait]: true },
    });
    const service = new TemplatePrebuildService(prisma, config());
    expect(await service.resolveMode(project.id)).toEqual({
      mode: "wait",
      reason: "microvm-native",
    });
  });

  postgresTest("shadows an org with compute access", async ({ prisma }) => {
    const project = await createProject(prisma, {
      workloadType: "CONTAINER",
      orgFlags: { [FEATURE_FLAG.hasComputeAccess]: true },
    });
    const service = new TemplatePrebuildService(prisma, config());
    expect(await service.resolveMode(project.id)).toEqual({
      mode: "shadow",
      reason: "compute-access",
    });
  });

  postgresTest("follows the shadow rollout percentage", async ({ prisma }) => {
    const project = await createProject(prisma, { workloadType: "CONTAINER" });
    expect(await new TemplatePrebuildService(prisma, config()).resolveMode(project.id)).toEqual({
      mode: "skip",
      reason: "none",
    });
    expect(
      await new TemplatePrebuildService(prisma, config({ shadowRolloutPct: 100 })).resolveMode(
        project.id
      )
    ).toEqual({ mode: "shadow", reason: "rollout" });
  });

  postgresTest("shadows a rollout-sampled project even with wait on", async ({ prisma }) => {
    const project = await createProject(prisma, {
      workloadType: "CONTAINER",
      orgFlags: { [FEATURE_FLAG.computeTemplatePrebuildWait]: true },
    });
    expect(
      await new TemplatePrebuildService(prisma, config({ shadowRolloutPct: 100 })).resolveMode(
        project.id
      )
    ).toEqual({ mode: "shadow", reason: "rollout" });
  });

  postgresTest("gives a rollout-sampled project the rollout mode", async ({ prisma }) => {
    const project = await createProject(prisma, { workloadType: "CONTAINER" });
    expect(
      await new TemplatePrebuildService(
        prisma,
        config({ shadowRolloutPct: 100, rolloutMode: "wait" })
      ).resolveMode(project.id)
    ).toEqual({ mode: "wait", reason: "rollout" });

    const overridden = await createProject(prisma, {
      workloadType: "CONTAINER",
      orgFlags: { [FEATURE_FLAG.computeTemplateRolloutMode]: "require" },
    });
    expect(
      await new TemplatePrebuildService(prisma, config({ shadowRolloutPct: 100 })).resolveMode(
        overridden.id
      )
    ).toEqual({ mode: "require", reason: "rollout" });
  });
});

describe("prebuild", () => {
  // Tests that do not check the template key point at a deployment that does not exist.
  const deployment = {
    deploymentId: "missing",
    deploymentFriendlyId: "deployment_abc",
    imageReference: IMAGE,
  };

  postgresTest("sends the pinned image with the bearer token", async ({ prisma }) => {
    const server = await builder(
      reply(201, { template_id: "a".repeat(64), template_source: "built" })
    );
    try {
      const project = await createProject(prisma, {
        workloadType: "MICROVM",
        orgFlags: { [FEATURE_FLAG.computeTemplatePrebuildWait]: true },
      });
      const row = await createDeployment(prisma, project);
      const service = new TemplatePrebuildService(prisma, config({ url: server.url }));
      const result = await service.prebuild({
        projectId: project.id,
        deploymentId: row.id,
        deploymentFriendlyId: row.friendlyId,
        imageReference: IMAGE,
        imageDigest: DIGEST,
      });

      expect(result).toMatchObject({ mode: "wait", reason: "microvm-native", outcome: "built" });
      expect(server.requests).toHaveLength(1);
      expect(server.requests[0].auth).toBe("Bearer builder-token");
      expect(JSON.parse(server.requests[0].body)).toEqual({
        image: `${IMAGE}@${DIGEST}`,
        machine_configs: [{ cpus: 0.5, memory_mb: 512 }],
        machines: [{ name: "small-1x", cpu: "0.5", memory: "0.5G" }],
        no_snap: true,
        deployment_id: row.friendlyId,
      });
    } finally {
      await server.close();
    }
  });

  // Catches: the worker's warmup command not reaching the builder, so the template is primed with
  // a generic command instead of the deploy's own imports
  postgresTest("sends the worker's warmup command", async ({ prisma }) => {
    const server = await builder(
      reply(201, { template_id: "a".repeat(64), template_source: "built" })
    );
    try {
      const project = await createProject(prisma, {
        workloadType: "MICROVM",
        orgFlags: { [FEATURE_FLAG.computeTemplatePrebuildWait]: true },
      });
      const row = await createDeployment(prisma, project);
      const command = ["node", "/app/worker.mjs", "--trigger-warmup", "/app"];
      await new TemplatePrebuildService(prisma, config({ url: server.url })).prebuild({
        projectId: project.id,
        deploymentId: row.id,
        deploymentFriendlyId: row.friendlyId,
        imageReference: IMAGE,
        imageDigest: DIGEST,
        workerMetadata: { packageVersion: "4.0.0", warmupCommand: command },
      });

      expect(server.requests).toHaveLength(1);
      expect(JSON.parse(server.requests[0].body).warmup).toEqual([command]);
    } finally {
      await server.close();
    }
  });

  // Catches: the template key not stored when the builder replies only after building the
  // deployment's warmed snapshot
  postgresTest(
    "asks for the deploy snapshot and stores the key it replies with",
    async ({ prisma }) => {
      const server = await builder(
        reply(201, { template_id: TEMPLATE_KEY, template_source: "built" })
      );
      try {
        const project = await createProject(prisma, {
          workloadType: "MICROVM",
          orgFlags: { [FEATURE_FLAG.computeTemplatePrebuildWait]: true },
        });
        const row = await createDeployment(prisma, project);
        const service = new TemplatePrebuildService(
          prisma,
          config({ url: server.url, deploySnapshots: true })
        );
        const result = await service.prebuild({
          projectId: project.id,
          deploymentId: row.id,
          deploymentFriendlyId: row.friendlyId,
          imageReference: IMAGE,
          imageDigest: DIGEST,
        });

        expect(result).toMatchObject({ mode: "wait", reason: "microvm-native", outcome: "built" });
        expect(JSON.parse(server.requests[0].body)).not.toHaveProperty("no_snap");
        const stored = await prisma.workerDeployment.findFirst({ where: { id: row.id } });
        expect(stored?.templateKey).toBe(TEMPLATE_KEY);
      } finally {
        await server.close();
      }
    }
  );

  // Catches: task presets sent on the request whose key a deploy waits for, so an extra shape
  // can hold finalisation past its timeout.
  postgresTest(
    "builds each task preset in a request of its own after the configured one",
    async ({ prisma }) => {
      const server = await builder(
        reply(201, { template_id: TEMPLATE_KEY, template_source: "built" })
      );
      try {
        const project = await createProject(prisma, {
          workloadType: "MICROVM",
          orgFlags: { [FEATURE_FLAG.computeTemplatePrebuildWait]: true },
        });
        const row = await createDeployment(prisma, project);
        const workerId = await createWorker(prisma, row, [
          { machineConfig: null, retryConfig: { outOfMemory: { machine: "medium-1x" } } },
          { machineConfig: { preset: "large-1x" }, retryConfig: null },
        ]);
        const result = await new TemplatePrebuildService(
          prisma,
          config({ url: server.url, deploySnapshots: true })
        ).prebuild({
          projectId: project.id,
          deploymentId: row.id,
          deploymentFriendlyId: row.friendlyId,
          imageReference: IMAGE,
          imageDigest: DIGEST,
          workerId,
        });

        expect(result).toMatchObject({ mode: "wait", reason: "microvm-native", outcome: "built" });
        await vi.waitFor(() => expect(server.requests).toHaveLength(3));
        const machines = server.requests.map((request) =>
          JSON.parse(request.body).machines.map((machine: { name: string }) => machine.name)
        );
        expect(machines).toEqual([["small-1x"], ["medium-1x"], ["large-1x"]]);
      } finally {
        await server.close();
      }
    }
  );

  postgresTest("skips the call when the image has no digest", async ({ prisma }) => {
    const server = await builder(reply(201, {}));
    try {
      const project = await createProject(prisma, { workloadType: "MICROVM" });
      const service = new TemplatePrebuildService(prisma, config({ url: server.url }));
      const result = await service.prebuild({
        ...deployment,
        projectId: project.id,
        imageDigest: undefined,
      });
      expect(result.mode).toBe("skip");
      expect(server.requests).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  postgresTest("counts a skip by its reason", async ({ prisma }) => {
    const metrics = createInMemoryMetrics();
    try {
      const project = await createProject(prisma, { workloadType: "MICROVM" });
      const service = new TemplatePrebuildService(
        prisma,
        config({ url: undefined }),
        undefined,
        templatePrebuildTelemetry(metrics.meter)
      );
      const result = await service.prebuild({
        ...deployment,
        projectId: project.id,
        imageDigest: DIGEST,
      });

      expect(result).toEqual({ mode: "skip", reason: "no-builder" });
      const exported = await metrics.getMetrics();
      const skips = exported
        .at(-1)
        ?.scopeMetrics.flatMap((scope) => scope.metrics)
        .find((metric) => metric.descriptor.name === "deploy.template_prebuild.skips");
      expect(skips?.dataPoints.map(({ attributes, value }) => ({ attributes, value }))).toEqual([
        { attributes: { reason: "no-builder", eligible: true }, value: 1 },
      ]);
    } finally {
      await metrics.shutdown();
    }
  });

  postgresTest("does not await the builder in shadow mode", async ({ prisma }) => {
    // Never answers, so prebuild can only return if it does not wait.
    const server = await builder(() => {});
    try {
      const project = await createProject(prisma, { workloadType: "MICROVM" });
      const service = new TemplatePrebuildService(
        prisma,
        config({ url: server.url, timeoutMs: 30_000 })
      );
      const result = await service.prebuild({
        ...deployment,
        projectId: project.id,
        imageDigest: DIGEST,
      });
      expect(result).toEqual({ mode: "shadow", reason: "microvm-native" });
      await vi.waitFor(() => expect(server.requests).toHaveLength(1));
    } finally {
      await server.close();
    }
  });

  postgresTest("carries on after a timeout in wait mode", async ({ prisma }) => {
    const server = await builder(() => {});
    try {
      const project = await createProject(prisma, {
        workloadType: "MICROVM",
        orgFlags: { [FEATURE_FLAG.computeTemplatePrebuildWait]: true },
      });
      const service = new TemplatePrebuildService(
        prisma,
        config({ url: server.url, timeoutMs: 200 })
      );
      const result = await service.prebuild({
        ...deployment,
        projectId: project.id,
        imageDigest: DIGEST,
      });
      expect(result.outcome).toBe("timeout");
    } finally {
      await server.close();
    }
  });

  postgresTest("tells the CLI it is building in wait mode", async ({ prisma }) => {
    const server = await builder(reply(500, { error: "pull failed" }));
    try {
      const project = await createProject(prisma, {
        workloadType: "MICROVM",
        orgFlags: { [FEATURE_FLAG.computeTemplatePrebuildWait]: true },
      });
      const written: string[] = [];
      const writer = new WritableStream<string>({
        write(chunk) {
          written.push(chunk);
        },
      }).getWriter();
      const service = new TemplatePrebuildService(prisma, config({ url: server.url }));
      await service.prebuild({
        ...deployment,
        projectId: project.id,
        imageDigest: DIGEST,
        writer,
      });
      expect(written.join("")).toContain("Building compute template...");
    } finally {
      await server.close();
    }
  });

  postgresTest("does not wait on a CLI that stops reading logs", async ({ prisma }) => {
    const server = await builder(reply(201, { template_id: TEMPLATE_KEY }));
    try {
      const project = await createProject(prisma, {
        workloadType: "MICROVM",
        orgFlags: { [FEATURE_FLAG.computeTemplatePrebuildWait]: true },
      });
      const row = await createDeployment(prisma, project);
      // A sink that never accepts a chunk, so each write stays pending.
      const writer = new WritableStream<string>({
        write: () => new Promise<void>(() => {}),
      }).getWriter();
      const service = new TemplatePrebuildService(prisma, config({ url: server.url }));
      const result = await service.prebuild({
        projectId: project.id,
        deploymentId: row.id,
        deploymentFriendlyId: row.friendlyId,
        imageReference: IMAGE,
        imageDigest: DIGEST,
        writer,
      });
      expect(result.outcome).toBe("built");
    } finally {
      await server.close();
    }
  });

  postgresTest("carries on after a builder error in wait mode", async ({ prisma }) => {
    const server = await builder(reply(500, { error: "pull failed" }));
    try {
      const project = await createProject(prisma, {
        workloadType: "MICROVM",
        orgFlags: { [FEATURE_FLAG.computeTemplatePrebuildWait]: true },
      });
      const service = new TemplatePrebuildService(prisma, config({ url: server.url }));
      const result = await service.prebuild({
        ...deployment,
        projectId: project.id,
        imageDigest: DIGEST,
      });
      expect(result.outcome).toBe("failed");
    } finally {
      await server.close();
    }
  });

  postgresTest("carries on when the builder is unreachable", async ({ prisma }) => {
    const server = await builder(() => {});
    const url = server.url;
    await server.close();

    const project = await createProject(prisma, {
      workloadType: "MICROVM",
      orgFlags: { [FEATURE_FLAG.computeTemplatePrebuildWait]: true },
    });
    const service = new TemplatePrebuildService(prisma, config({ url }));
    const result = await service.prebuild({
      ...deployment,
      projectId: project.id,
      imageDigest: DIGEST,
    });
    expect(result.outcome).toBe("failed");
  });

  postgresTest("reports a template the mirror already had", async ({ prisma }) => {
    const server = await builder(
      reply(201, { template_id: "a".repeat(64), template_source: "mirror" })
    );
    try {
      const project = await createProject(prisma, {
        workloadType: "MICROVM",
        orgFlags: { [FEATURE_FLAG.computeTemplatePrebuildWait]: true },
      });
      const row = await createDeployment(prisma, project);
      const service = new TemplatePrebuildService(prisma, config({ url: server.url }));
      const result = await service.prebuild({
        projectId: project.id,
        deploymentId: row.id,
        deploymentFriendlyId: row.friendlyId,
        imageReference: IMAGE,
        imageDigest: DIGEST,
      });
      expect(result.outcome).toBe("already_there");
      expect(await storedTemplateKey(prisma, row.id)).toBe("a".repeat(64));
    } finally {
      await server.close();
    }
  });

  postgresTest("stores the template key before returning in wait mode", async ({ prisma }) => {
    const server = await builder(
      reply(201, { template_id: TEMPLATE_KEY, template_source: "built" })
    );
    try {
      const project = await createProject(prisma, {
        workloadType: "MICROVM",
        orgFlags: { [FEATURE_FLAG.computeTemplatePrebuildWait]: true },
      });
      const row = await createDeployment(prisma, project);
      const service = new TemplatePrebuildService(prisma, config({ url: server.url }));
      const result = await service.prebuild({
        projectId: project.id,
        deploymentId: row.id,
        deploymentFriendlyId: row.friendlyId,
        imageReference: IMAGE,
        imageDigest: DIGEST,
      });
      expect(result.outcome).toBe("built");
      expect(JSON.parse(server.requests[0].body).deployment_id).toBe(row.friendlyId);
      expect(await storedTemplateKey(prisma, row.id)).toBe(TEMPLATE_KEY);
    } finally {
      await server.close();
    }
  });

  postgresTest(
    "stores the template key when the background call completes in shadow mode",
    async ({ prisma }) => {
      let answer: (() => void) | undefined;
      const server = await builder((_req, _body, res) => {
        answer = () => reply(201, { template_id: TEMPLATE_KEY })(_req, _body, res);
      });
      try {
        const project = await createProject(prisma, { workloadType: "MICROVM" });
        // Finalisation has already moved on by the time the builder answers.
        const row = await createDeployment(prisma, project, {
          status: "DEPLOYED",
          imageReference: `${IMAGE}@${DIGEST}`,
        });
        const service = new TemplatePrebuildService(
          prisma,
          config({ url: server.url, timeoutMs: 30_000 })
        );
        const result = await service.prebuild({
          projectId: project.id,
          deploymentId: row.id,
          deploymentFriendlyId: row.friendlyId,
          imageReference: IMAGE,
          imageDigest: DIGEST,
        });
        expect(result.mode).toBe("shadow");
        await vi.waitFor(() => expect(answer).toBeDefined());
        expect(await storedTemplateKey(prisma, row.id)).toBeNull();

        answer!();
        await vi.waitFor(async () =>
          expect(await storedTemplateKey(prisma, row.id)).toBe(TEMPLATE_KEY)
        );
      } finally {
        await server.close();
      }
    }
  );

  postgresTest(
    "does not store the key on a deployment finalised with another image",
    async ({ prisma }) => {
      const server = await builder(reply(201, { template_id: TEMPLATE_KEY }));
      try {
        const project = await createProject(prisma, { workloadType: "MICROVM" });
        const row = await createDeployment(prisma, project, {
          status: "DEPLOYED",
          imageReference: `${IMAGE}@sha256:${"b".repeat(64)}`,
        });
        const service = new TemplatePrebuildService(prisma, config({ url: server.url }));
        const result = await service.build(`${IMAGE}@${DIGEST}`, "shadow", {
          id: row.id,
          friendlyId: row.friendlyId,
        });
        expect(result).toMatchObject({ outcome: "failed", reason: "not_stored" });
        expect(await storedTemplateKey(prisma, row.id)).toBeNull();
      } finally {
        await server.close();
      }
    }
  );

  postgresTest("does not hold wait mode past the timeout on a slow write", async ({ prisma }) => {
    const server = await builder(reply(201, { template_id: TEMPLATE_KEY }));
    let release: (() => void) | undefined;
    let lock: Promise<unknown> | undefined;
    try {
      const project = await createProject(prisma, {
        workloadType: "MICROVM",
        orgFlags: { [FEATURE_FLAG.computeTemplatePrebuildWait]: true },
      });
      const row = await createDeployment(prisma, project);

      // Hold the row lock so the template key update blocks.
      let locked: () => void;
      const isLocked = new Promise<void>((resolve) => (locked = resolve));
      lock = $transaction(
        prisma,
        "holdTemplatePrebuildLock",
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM "WorkerDeployment" WHERE id = ${row.id} FOR UPDATE`;
          locked();
          await new Promise<void>((resolve) => (release = resolve));
        },
        { timeout: 30_000 }
      );
      await isLocked;

      const service = new TemplatePrebuildService(
        prisma,
        config({ url: server.url, timeoutMs: 1_000 })
      );
      const startedAt = Date.now();
      const result = await service.prebuild({
        projectId: project.id,
        deploymentId: row.id,
        deploymentFriendlyId: row.friendlyId,
        imageReference: IMAGE,
        imageDigest: DIGEST,
      });
      // The key is not known to be stored yet, so the caller sees a timeout.
      expect(result.outcome).toBe("timeout");
      expect(Date.now() - startedAt).toBeLessThan(5_000);

      release!();
      await lock;
      await vi.waitFor(async () =>
        expect(await storedTemplateKey(prisma, row.id)).toBe(TEMPLATE_KEY)
      );
    } finally {
      release?.();
      await lock?.catch(() => {});
      await server.close();
    }
  });

  for (const [name, body] of [
    ["an invalid", { template_id: TEMPLATE_KEY.toUpperCase() }],
    ["a missing", { template_source: "built" }],
  ] as const) {
    postgresTest(`stores nothing for ${name} template id`, async ({ prisma }) => {
      const server = await builder(reply(201, body));
      try {
        const project = await createProject(prisma, {
          workloadType: "MICROVM",
          orgFlags: { [FEATURE_FLAG.computeTemplatePrebuildWait]: true },
        });
        const fresh = await createDeployment(prisma, project);
        const existing = await createDeployment(prisma, project, { templateKey: TEMPLATE_KEY });
        const service = new TemplatePrebuildService(prisma, config({ url: server.url }));
        for (const row of [fresh, existing]) {
          const result = await service.prebuild({
            projectId: project.id,
            deploymentId: row.id,
            deploymentFriendlyId: row.friendlyId,
            imageReference: IMAGE,
            imageDigest: DIGEST,
          });
          expect(result.outcome).toBe("failed");
        }
        expect(await storedTemplateKey(prisma, fresh.id)).toBeNull();
        expect(await storedTemplateKey(prisma, existing.id)).toBe(TEMPLATE_KEY);
      } finally {
        await server.close();
      }
    });
  }

  postgresTest("leaves the template key unset after a builder failure", async ({ prisma }) => {
    const server = await builder(reply(500, { template_id: TEMPLATE_KEY, error: "pull failed" }));
    try {
      const project = await createProject(prisma, {
        workloadType: "MICROVM",
        orgFlags: { [FEATURE_FLAG.computeTemplatePrebuildWait]: true },
      });
      const row = await createDeployment(prisma, project);
      const service = new TemplatePrebuildService(prisma, config({ url: server.url }));
      const result = await service.prebuild({
        projectId: project.id,
        deploymentId: row.id,
        deploymentFriendlyId: row.friendlyId,
        imageReference: IMAGE,
        imageDigest: DIGEST,
      });
      expect(result.outcome).toBe("failed");
      expect(await storedTemplateKey(prisma, row.id)).toBeNull();
    } finally {
      await server.close();
    }
  });

  it("never rejects, even when mode resolution throws", async () => {
    const broken = {
      project: {
        findFirst: () => Promise.reject(new Error("database down")),
      },
    } as any;
    const service = new TemplatePrebuildService(broken, config());
    await expect(
      service.prebuild({ ...deployment, projectId: "proj", imageDigest: DIGEST })
    ).resolves.toEqual({ mode: "skip" });
  });
});

describe("requestBuilds", () => {
  const PINNED = `${IMAGE}@${DIGEST}`;

  postgresTest(
    "builds deployments by id or friendly id and reports each outcome",
    async ({ prisma }) => {
      const server = await builder(reply(200, { template_id: TEMPLATE_KEY }));
      try {
        const project = await createProject(prisma);
        const byId = await createDeployment(prisma, project, {
          status: "DEPLOYED",
          imageReference: PINNED,
        });
        const old = await createDeployment(prisma, project, {
          status: "DEPLOYED",
          imageReference: PINNED,
          deployedAt: new Date("2025-01-01T00:00:00Z"),
        });
        const keyed = await createDeployment(prisma, project, {
          status: "DEPLOYED",
          imageReference: PINNED,
          templateKey: "b".repeat(64),
        });
        const unpinned = await createDeployment(prisma, project, { status: "DEPLOYED" });
        const service = new TemplatePrebuildService(prisma, config({ url: server.url }));

        const results = await service.requestBuilds({
          deploymentIds: [byId.id, old.friendlyId, keyed.id, unpinned.id, "deployment_missing"],
        });

        expect(results).toEqual([
          {
            deploymentId: byId.id,
            ...described(byId, project),
            outcome: "built",
            templateKey: TEMPLATE_KEY,
          },
          {
            deploymentId: old.friendlyId,
            ...described(old, project),
            outcome: "built",
            templateKey: TEMPLATE_KEY,
          },
          {
            deploymentId: keyed.id,
            ...described(keyed, project),
            templateKey: "b".repeat(64),
            outcome: "skipped",
            reason: "has_key",
          },
          {
            deploymentId: unpinned.id,
            ...described(unpinned, project),
            outcome: "skipped",
            reason: "no_pinned_image",
          },
          { deploymentId: "deployment_missing", outcome: "not_found" },
        ]);
        expect(server.requests).toHaveLength(2);
        expect(JSON.parse(server.requests[0].body).image).toBe(PINNED);
        expect(await storedTemplateKey(prisma, byId.id)).toBe(TEMPLATE_KEY);
        expect(await storedTemplateKey(prisma, old.id)).toBe(TEMPLATE_KEY);
        expect(await storedTemplateKey(prisma, keyed.id)).toBe("b".repeat(64));
      } finally {
        await server.close();
      }
    }
  );

  postgresTest("force rebuilds a deployment that has a key", async ({ prisma }) => {
    const server = await builder(reply(200, { template_id: TEMPLATE_KEY }));
    try {
      const project = await createProject(prisma);
      const keyed = await createDeployment(prisma, project, {
        status: "DEPLOYED",
        imageReference: PINNED,
        templateKey: "b".repeat(64),
      });
      const service = new TemplatePrebuildService(prisma, config({ url: server.url }));

      const [result] = await service.requestBuilds({ deploymentIds: [keyed.id], force: true });

      expect(result).toMatchObject({ outcome: "built" });
      expect(await storedTemplateKey(prisma, keyed.id)).toBe(TEMPLATE_KEY);
    } finally {
      await server.close();
    }
  });

  // Catches: a non-forced backfill replacing a stored key, which strands runs suspended on the
  // template the old key names, or a forced one that no longer replaces it
  for (const { name, stored, force, outcome, after } of [
    {
      name: "stores a key when none is stored",
      stored: undefined,
      force: false,
      outcome: "built",
      after: TEMPLATE_KEY,
    },
    {
      name: "keeps an identical stored key",
      stored: TEMPLATE_KEY,
      force: false,
      outcome: "built",
      after: TEMPLATE_KEY,
    },
    {
      name: "leaves a different stored key as key_differs",
      stored: "b".repeat(64),
      force: false,
      outcome: "key_differs",
      after: "b".repeat(64),
    },
    {
      name: "replaces a different stored key with force",
      stored: "b".repeat(64),
      force: true,
      outcome: "built",
      after: TEMPLATE_KEY,
    },
  ]) {
    postgresTest(`with deploy snapshots, ${name}`, async ({ prisma }) => {
      const server = await builder(reply(200, { template_id: TEMPLATE_KEY }));
      try {
        const project = await createProject(prisma);
        const row = await createDeployment(prisma, project, {
          status: "DEPLOYED",
          imageReference: PINNED,
          templateKey: stored,
        });
        const service = new TemplatePrebuildService(
          prisma,
          config({ url: server.url, deploySnapshots: true })
        );

        const [result] = await service.requestBuilds({ deploymentIds: [row.id], force });

        expect(result.outcome).toBe(outcome);
        expect(result.templateKey).toBe(after);
        expect(await storedTemplateKey(prisma, row.id)).toBe(after);
      } finally {
        await server.close();
      }
    });
  }

  postgresTest(
    "leaves a named machine's different stored key as key_differs",
    async ({ prisma }) => {
      const machineImage = `${IMAGE}.coding-box@${DIGEST}`;
      const server = await builder(reply(200, { template_id: TEMPLATE_KEY }));
      try {
        const project = await createProject(prisma);
        const row = await createDeployment(prisma, project, {
          status: "DEPLOYED",
          imageReference: PINNED,
          templateKey: TEMPLATE_KEY,
        });
        await prisma.workerDeploymentMachine.create({
          data: {
            deploymentId: row.id,
            machineId: "coding-box",
            imageReference: machineImage,
            templateKey: "b".repeat(64),
          },
        });
        const workerId = await createWorker(prisma, row, [
          { machineConfig: { preset: "medium-1x", name: "coding-box" }, retryConfig: null },
        ]);
        await prisma.workerDeployment.update({ where: { id: row.id }, data: { workerId } });
        const service = new TemplatePrebuildService(
          prisma,
          config({ url: server.url, deploySnapshots: true })
        );

        const [result] = await service.requestBuilds({ deploymentIds: [row.id] });

        // Raised to the deployment, as callers such as compute-migrate read only its outcome.
        expect(result.outcome).toBe("key_differs");
        expect(result.machines).toEqual([{ machineId: "coding-box", outcome: "key_differs" }]);
        const machine = await prisma.workerDeploymentMachine.findFirstOrThrow({
          where: { deploymentId: row.id, machineId: "coding-box" },
        });
        expect(machine.templateKey).toBe("b".repeat(64));
      } finally {
        await server.close();
      }
    }
  );

  // Catches: a machine's kept key hiding a rate-limited image build, so the retry job stops
  // while the deployment still has no key
  postgresTest(
    "keeps a rate-limited image outcome over a machine's key_differs",
    async ({ prisma }) => {
      const machineImage = `${IMAGE}.coding-box@${DIGEST}`;
      const server = await builder((req, body, res) =>
        JSON.parse(body).image === machineImage
          ? reply(200, { template_id: TEMPLATE_KEY })(req, body, res)
          : reply(429, { code: "busy" })(req, body, res)
      );
      try {
        const project = await createProject(prisma);
        const row = await createDeployment(prisma, project, {
          status: "DEPLOYED",
          imageReference: PINNED,
        });
        await prisma.workerDeploymentMachine.create({
          data: {
            deploymentId: row.id,
            machineId: "coding-box",
            imageReference: machineImage,
            templateKey: "b".repeat(64),
          },
        });
        const workerId = await createWorker(prisma, row, [
          { machineConfig: { preset: "medium-1x", name: "coding-box" }, retryConfig: null },
        ]);
        await prisma.workerDeployment.update({ where: { id: row.id }, data: { workerId } });
        // A busy wait longer than the budget, so the 429 is final at once.
        const service = new TemplatePrebuildService(
          prisma,
          config({ url: server.url, deploySnapshots: true, busyRetryMs: 60_000 })
        );

        const [result] = await service.requestBuilds({ deploymentIds: [row.id] });

        expect(result.outcome).toBe("rate_limited");
        expect(result.machines).toEqual([{ machineId: "coding-box", outcome: "key_differs" }]);
      } finally {
        await server.close();
      }
    }
  );

  // Catches: a deployment whose key came from a build without deploy snapshots being skipped as
  // has_key, so its deploy snapshots, its machines' and its task presets' are never built
  postgresTest(
    "with deploy snapshots, asks the builder for a keyed deployment and reports each snapshot",
    async ({ prisma }) => {
      const machineKey = "f".repeat(64);
      const machineImage = `${IMAGE}.coding-box@${DIGEST}`;
      const server = await builder((req, body, res) => {
        const request = JSON.parse(body);
        const machine = request.machines[0];
        const isMachine = request.image === machineImage;
        reply(201, {
          template_id: isMachine ? machineKey : TEMPLATE_KEY,
          template_source: "local",
          deploy_snapshots: [
            {
              machine_config: { cpus: Number(machine.cpu), memory_mb: 1024 },
              outcome: machine.name === "small-1x" ? "found" : "built",
            },
          ],
        })(req, body, res);
      });
      try {
        const project = await createProject(prisma);
        const row = await createDeployment(prisma, project, {
          status: "DEPLOYED",
          imageReference: PINNED,
          templateKey: TEMPLATE_KEY,
        });
        await prisma.workerDeploymentMachine.create({
          data: {
            deploymentId: row.id,
            machineId: "coding-box",
            imageReference: machineImage,
            templateKey: machineKey,
          },
        });
        const workerId = await createWorker(prisma, row, [
          { machineConfig: { preset: "large-1x" }, retryConfig: null },
          { machineConfig: { preset: "medium-1x", name: "coding-box" }, retryConfig: null },
        ]);
        await prisma.workerDeployment.update({ where: { id: row.id }, data: { workerId } });
        const service = new TemplatePrebuildService(
          prisma,
          config({ url: server.url, deploySnapshots: true })
        );

        const [result] = await service.requestBuilds({ deploymentIds: [row.id] });

        const bodies = server.requests.map((request) => JSON.parse(request.body));
        expect(bodies.map((body) => [body.image, body.machines[0].name])).toEqual([
          [PINNED, "small-1x"],
          [machineImage, "medium-1x"],
          [PINNED, "large-1x"],
        ]);
        expect(bodies.every((body) => !("no_snap" in body))).toBe(true);
        expect(result).toEqual({
          deploymentId: row.id,
          ...described(row, project),
          outcome: "already_there",
          templateKey: TEMPLATE_KEY,
          machines: [{ machineId: "coding-box", outcome: "already_there" }],
          deploySnapshots: [
            { cpus: 0.5, memoryMb: 1024, outcome: "found" },
            { machineId: "coding-box", cpus: 1, memoryMb: 1024, outcome: "built" },
            { cpus: 4, memoryMb: 1024, outcome: "built" },
          ],
        });
      } finally {
        await server.close();
      }
    }
  );

  postgresTest("reports rate_limited when a retry exceeds the budget", async ({ prisma }) => {
    const server = await builder(reply(429, { error: "slow down" }));
    const metrics = createInMemoryMetrics();
    try {
      const project = await createProject(prisma);
      const row = await createDeployment(prisma, project, {
        status: "DEPLOYED",
        imageReference: PINNED,
      });
      const service = new TemplatePrebuildService(
        prisma,
        config({ url: server.url, timeoutMs: 500 }),
        undefined,
        templatePrebuildTelemetry(metrics.meter)
      );

      const [result] = await service.requestBuilds({ deploymentIds: [row.id] });

      expect(result).toMatchObject({ outcome: "rate_limited" });
      expect(await storedTemplateKey(prisma, row.id)).toBeNull();
      const points = (await metrics.getMetrics())
        .at(-1)
        ?.scopeMetrics.flatMap(({ metrics }) => metrics);
      expect(
        points?.find(
          ({ descriptor }) => descriptor.name === "deploy.template_prebuild.busy_retries"
        )
      ).toBeUndefined();
      expect(
        points?.find(
          ({ descriptor }) => descriptor.name === "deploy.template_prebuild.busy_wait_ms"
        )?.dataPoints
      ).toMatchObject([{ attributes: { mode: "shadow" }, value: { count: 1, sum: 0 } }]);
    } finally {
      await metrics.shutdown();
      await server.close();
    }
  });

  postgresTest("records each re-POST after a 429 or 504 response", async ({ prisma }) => {
    const metrics = createInMemoryMetrics();
    const sockets = new Set<IncomingMessage["socket"]>();
    const replies = [reply(429, { code: "busy" }), reply(504, { error: "gateway timeout" })];
    const server = await builder((req, body, res) => {
      sockets.add(req.socket);
      (replies.shift() ?? reply(201, { template_id: TEMPLATE_KEY, template_source: "built" }))(
        req,
        body,
        res
      );
    });
    try {
      const project = await createProject(prisma, {
        workloadType: "MICROVM",
        orgFlags: { [FEATURE_FLAG.computeTemplatePrebuildWait]: true },
      });
      const row = await createDeployment(prisma, project);
      const service = new TemplatePrebuildService(
        prisma,
        config({ url: server.url, busyRetryMs: 10 }),
        undefined,
        templatePrebuildTelemetry(metrics.meter)
      );

      const result = await service.prebuild({
        projectId: project.id,
        deploymentId: row.id,
        deploymentFriendlyId: row.friendlyId,
        imageReference: IMAGE,
        imageDigest: DIGEST,
      });

      expect(result).toMatchObject({ mode: "wait", outcome: "built", busyRetries: 2 });
      expect(await storedTemplateKey(prisma, row.id)).toBe(TEMPLATE_KEY);
      expect(server.requests).toHaveLength(3);
      expect(sockets.size).toBe(3);
      const points = (await metrics.getMetrics())
        .at(-1)
        ?.scopeMetrics.flatMap(({ metrics }) => metrics);
      const retries = points?.find(
        ({ descriptor }) => descriptor.name === "deploy.template_prebuild.busy_retries"
      );
      expect(retries?.dataPoints.map(({ attributes, value }) => ({ attributes, value }))).toEqual([
        { attributes: { mode: "wait", status: 429 }, value: 1 },
        { attributes: { mode: "wait", status: 504 }, value: 1 },
      ]);
      const wait = points?.find(
        ({ descriptor }) => descriptor.name === "deploy.template_prebuild.busy_wait_ms"
      );
      expect(wait?.dataPoints).toMatchObject([
        { attributes: { mode: "wait" }, value: { count: 1, sum: expect.any(Number) } },
      ]);
      expect(wait?.dataPoints[0]?.value).not.toMatchObject({ sum: 0 });
    } finally {
      await metrics.shutdown();
      await server.close();
    }
  });

  postgresTest("waits before asking again after a 504", async ({ prisma }) => {
    const busyRetryMs = 200;
    const requestTimes: number[] = [];
    const server = await builder((req, body, res) => {
      requestTimes.push(performance.now());
      (requestTimes.length === 1
        ? reply(504, { error: "no answer within 300s" })
        : reply(201, { template_id: TEMPLATE_KEY, template_source: "mirror" }))(req, body, res);
    });
    try {
      const project = await createProject(prisma);
      const row = await createDeployment(prisma, project, {
        status: "DEPLOYED",
        imageReference: PINNED,
      });
      const service = new TemplatePrebuildService(prisma, config({ url: server.url, busyRetryMs }));

      const [result] = await service.requestBuilds({ deploymentIds: [row.id] });

      expect(result).toMatchObject({ outcome: "already_there", templateKey: TEMPLATE_KEY });
      expect(requestTimes).toHaveLength(2);
      // Jitter can halve the delay. Allow 1 ms for timer resolution.
      expect(requestTimes[1]! - requestTimes[0]!).toBeGreaterThanOrEqual(busyRetryMs / 2 - 1);
    } finally {
      await server.close();
    }
  });

  postgresTest(
    "reports a stored key the mirror already had as already_there",
    async ({ prisma }) => {
      const server = await builder(
        reply(200, { template_id: TEMPLATE_KEY, template_source: "mirror" })
      );
      try {
        const project = await createProject(prisma);
        const row = await createDeployment(prisma, project, {
          status: "DEPLOYED",
          imageReference: PINNED,
        });
        const service = new TemplatePrebuildService(prisma, config({ url: server.url }));

        const [result] = await service.requestBuilds({ deploymentIds: [row.id] });

        expect(result).toEqual({
          deploymentId: row.id,
          ...described(row, project),
          outcome: "already_there",
          templateKey: TEMPLATE_KEY,
        });
        expect(await storedTemplateKey(prisma, row.id)).toBe(TEMPLATE_KEY);
      } finally {
        await server.close();
      }
    }
  );

  postgresTest("reports an invalid template id as failed", async ({ prisma }) => {
    const server = await builder(reply(200, { template_id: "not-a-key" }));
    try {
      const project = await createProject(prisma);
      const row = await createDeployment(prisma, project, {
        status: "DEPLOYED",
        imageReference: PINNED,
      });
      const service = new TemplatePrebuildService(prisma, config({ url: server.url }));

      const [result] = await service.requestBuilds({ deploymentIds: [row.id] });

      expect(result).toEqual({
        deploymentId: row.id,
        ...described(row, project),
        outcome: "failed",
        reason: "invalid_template_id",
      });
      expect(await storedTemplateKey(prisma, row.id)).toBeNull();
    } finally {
      await server.close();
    }
  });

  postgresTest("reports failed when the store guard matches no row", async ({ prisma }) => {
    const project = await createProject(prisma);
    const row = await createDeployment(prisma, project, {
      status: "DEPLOYED",
      imageReference: PINNED,
    });
    // The deployment's image changes while the builder works, so the guard rejects the write.
    const server = await builder((req, body, res) => {
      prisma.workerDeployment
        .update({
          where: { id: row.id },
          data: { imageReference: `${IMAGE}@sha256:${"b".repeat(64)}` },
        })
        .then(() => reply(200, { template_id: TEMPLATE_KEY })(req, body, res));
    });
    try {
      const service = new TemplatePrebuildService(prisma, config({ url: server.url }));

      const [result] = await service.requestBuilds({ deploymentIds: [row.id] });

      expect(result).toEqual({
        deploymentId: row.id,
        ...described(row, project),
        outcome: "failed",
        reason: "not_stored",
      });
      expect(await storedTemplateKey(prisma, row.id)).toBeNull();
    } finally {
      await server.close();
    }
  });

  postgresTest("reports failed when the key write errors", async ({ prisma }) => {
    const server = await builder(reply(200, { template_id: TEMPLATE_KEY }));
    try {
      const project = await createProject(prisma);
      const row = await createDeployment(prisma, project, {
        status: "DEPLOYED",
        imageReference: PINNED,
      });

      // A read-only transaction lets the lookup through but makes the update fail.
      const results = await $transaction(
        prisma,
        "readOnlyTemplateStore",
        async (tx) => {
          await tx.$executeRaw`SET TRANSACTION READ ONLY`;
          const service = new TemplatePrebuildService(tx, config({ url: server.url }));
          return service.requestBuilds({ deploymentIds: [row.id] });
        },
        { timeout: 30_000 }
      );

      expect(results?.[0]).toEqual({
        deploymentId: row.id,
        ...described(row, project),
        outcome: "failed",
        reason: "store_error",
      });
      expect(await storedTemplateKey(prisma, row.id)).toBeNull();
    } finally {
      await server.close();
    }
  });

  postgresTest("skips every deployment when no builder is configured", async ({ prisma }) => {
    const project = await createProject(prisma);
    const row = await createDeployment(prisma, project, {
      status: "DEPLOYED",
      imageReference: PINNED,
    });
    const service = new TemplatePrebuildService(prisma, config({ url: undefined }));

    await expect(service.requestBuilds({ deploymentIds: [row.id] })).resolves.toEqual([
      {
        deploymentId: row.id,
        ...described(row, project),
        outcome: "skipped",
        reason: "no_builder",
      },
    ]);
  });

  postgresTest("finds a deployment by its short code", async ({ prisma }) => {
    const server = await builder(reply(200, { template_id: TEMPLATE_KEY }));
    try {
      const project = await createProject(prisma);
      const row = await createDeployment(prisma, project, {
        status: "DEPLOYED",
        imageReference: PINNED,
      });
      const service = new TemplatePrebuildService(prisma, config({ url: server.url }));

      const [result] = await service.requestBuilds({ deploymentIds: [row.shortCode] });

      expect(result).toEqual({
        deploymentId: row.shortCode,
        ...described(row, project),
        outcome: "built",
        templateKey: TEMPLATE_KEY,
      });
      expect(await storedTemplateKey(prisma, row.id)).toBe(TEMPLATE_KEY);
    } finally {
      await server.close();
    }
  });

  postgresTest("builds nothing for a short code two projects share", async ({ prisma }) => {
    const server = await builder(reply(200, { template_id: TEMPLATE_KEY }));
    try {
      const first = await createDeployment(prisma, await createProject(prisma), {
        status: "DEPLOYED",
        imageReference: PINNED,
      });
      const second = await createDeployment(prisma, await createProject(prisma), {
        status: "DEPLOYED",
        imageReference: PINNED,
      });
      await prisma.workerDeployment.update({
        where: { id: second.id },
        data: { shortCode: first.shortCode },
      });
      const service = new TemplatePrebuildService(prisma, config({ url: server.url }));

      const results = await service.requestBuilds({ deploymentIds: [first.shortCode] });

      expect(results).toEqual([{ deploymentId: first.shortCode, outcome: "ambiguous" }]);
      expect(server.requests).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  postgresTest("waits past the default timeout when given a longer one", async ({ prisma }) => {
    const server = await builder((req, body, res) => {
      setTimeout(() => reply(200, { template_id: TEMPLATE_KEY })(req, body, res), 300);
    });
    try {
      const project = await createProject(prisma);
      const row = await createDeployment(prisma, project, {
        status: "DEPLOYED",
        imageReference: PINNED,
      });
      const service = new TemplatePrebuildService(
        prisma,
        config({ url: server.url, timeoutMs: 100 })
      );

      const [short] = await service.requestBuilds({ deploymentIds: [row.id] });
      expect(short).toMatchObject({ outcome: "timeout" });
      expect(await storedTemplateKey(prisma, row.id)).toBeNull();

      const seen: unknown[] = [];
      const [long] = await service.requestBuilds({
        deploymentIds: [row.id],
        timeoutMs: 5_000,
        onResult: (result) => seen.push(result),
      });
      expect(long).toMatchObject({ outcome: "built", templateKey: TEMPLATE_KEY });
      expect(seen).toEqual([long]);
      expect(await storedTemplateKey(prisma, row.id)).toBe(TEMPLATE_KEY);
    } finally {
      await server.close();
    }
  });

  // Catches: a machine's template key landing on the deployment's own key, or on no machine
  postgresTest(
    "builds each machine image and stores its key under the machine",
    async ({ prisma }) => {
      const machineKey = "f".repeat(64);
      const machineImage = `${IMAGE}.coding-box@${DIGEST}`;
      const server = await builder((req, body, res) =>
        reply(201, {
          template_id: JSON.parse(body).image === machineImage ? machineKey : TEMPLATE_KEY,
        })(req, body, res)
      );
      try {
        const project = await createProject(prisma, {
          workloadType: "MICROVM",
          orgFlags: { [FEATURE_FLAG.computeTemplatePrebuildWait]: true },
        });
        const row = await createDeployment(prisma, project);
        const machineImages = [{ machineId: "coding-box", imageReference: machineImage }];
        await prisma.workerDeploymentMachine.createMany({
          data: machineImages.map((machine) => ({ ...machine, deploymentId: row.id })),
        });
        const workerId = await createWorker(prisma, row, [
          { machineConfig: { preset: "medium-1x", name: "coding-box" }, retryConfig: null },
        ]);
        const service = new TemplatePrebuildService(prisma, config({ url: server.url }));

        await service.prebuild({
          projectId: project.id,
          deploymentId: row.id,
          deploymentFriendlyId: row.friendlyId,
          imageReference: IMAGE,
          imageDigest: DIGEST,
          workerId,
          machineImages,
        });

        const machineRequest = server.requests
          .map((request) => JSON.parse(request.body))
          .find((body) => body.image === machineImage);
        expect(machineRequest.machines).toEqual([{ name: "medium-1x", cpu: "1", memory: "2G" }]);
        const stored = await prisma.workerDeployment.findFirst({
          where: { id: row.id },
          select: {
            templateKey: true,
            machines: { select: { machineId: true, imageReference: true, templateKey: true } },
          },
        });
        expect(stored.templateKey).toBe(TEMPLATE_KEY);
        expect(stored.machines).toEqual([
          { machineId: "coding-box", imageReference: machineImage, templateKey: machineKey },
        ]);
      } finally {
        await server.close();
      }
    }
  );
  // Catches: each named machine getting a fresh builder timeout, so a wait-mode deploy waits
  // that timeout once per machine and can outlast the deploy's own timeout
  postgresTest(
    "waits for the image and its named machines within one builder timeout",
    async ({ prisma }) => {
      const timeoutMs = 400;
      const machineImage = `${IMAGE}.coding-box@${DIGEST}`;
      const server = await builder((req, body, res) => {
        setTimeout(() => reply(201, { template_id: TEMPLATE_KEY })(req, body, res), 300);
      });
      try {
        const project = await createProject(prisma, {
          workloadType: "MICROVM",
          orgFlags: { [FEATURE_FLAG.computeTemplatePrebuildWait]: true },
        });
        const row = await createDeployment(prisma, project);
        const machineImages = [{ machineId: "coding-box", imageReference: machineImage }];
        await prisma.workerDeploymentMachine.createMany({
          data: machineImages.map((machine) => ({ ...machine, deploymentId: row.id })),
        });
        const workerId = await createWorker(prisma, row, [
          { machineConfig: { preset: "medium-1x", name: "coding-box" }, retryConfig: null },
        ]);
        const service = new TemplatePrebuildService(prisma, config({ url: server.url, timeoutMs }));

        const startedAt = performance.now();
        const result = await service.prebuild({
          projectId: project.id,
          deploymentId: row.id,
          deploymentFriendlyId: row.friendlyId,
          imageReference: IMAGE,
          imageDigest: DIGEST,
          workerId,
          machineImages,
        });

        expect(performance.now() - startedAt).toBeLessThan(timeoutMs + 200);
        expect(result).toMatchObject({ mode: "wait", outcome: "timeout" });
        expect(await storedTemplateKey(prisma, row.id)).toBe(TEMPLATE_KEY);
      } finally {
        await server.close();
      }
    }
  );
});

type QueuedRetry = {
  id: string;
  job: string;
  payload: { deploymentId: string; organizationId?: string; reason: string };
  availableAt: Date;
};

/** The retries queued for one deployment; an earlier test's late retry can land on the mock too. */
function queuedRetries(deploymentId: string): QueuedRetry[] {
  return enqueueOnce.mock.calls
    .map(([options]) => options as QueuedRetry)
    .filter((options) => options.payload.deploymentId === deploymentId);
}

/** Lets a prebuild's unawaited retry decision run. */
function settle() {
  return new Promise((resolve) => setTimeout(resolve, 50));
}

describe("prebuild retries", () => {
  beforeEach(() => enqueueOnce.mockClear());

  const failures: { name: string; handler: Handler; overrides: Partial<TemplateBuilderConfig> }[] =
    [
      { name: "timeout", handler: () => {}, overrides: { timeoutMs: 200 } },
      { name: "failed", handler: reply(500, { error: "pull failed" }), overrides: {} },
      // A busy wait longer than the budget, so the first 429 is the answer.
      {
        name: "rate_limited",
        handler: reply(429, { code: "busy" }),
        overrides: { busyRetryMs: 60_000 },
      },
    ];

  for (const { name, handler, overrides } of failures) {
    // Catches: a wait-mode deploy that goes live with no key and is never built again, so its
    // microVM-region runs land on containers for the version's whole life.
    postgresTest(`queues a retry after a ${name} build in wait mode`, async ({ prisma }) => {
      const server = await builder(handler);
      try {
        const project = await createProject(prisma, {
          workloadType: "MICROVM",
          orgFlags: { [FEATURE_FLAG.computeTemplatePrebuildWait]: true },
        });
        const row = await createDeployment(prisma, project);
        const service = new TemplatePrebuildService(
          prisma,
          config({ url: server.url, ...overrides })
        );
        const before = Date.now();

        const result = await service.prebuild({
          projectId: project.id,
          deploymentId: row.id,
          deploymentFriendlyId: row.friendlyId,
          imageReference: IMAGE,
          imageDigest: DIGEST,
        });

        expect(result.outcome).toBe(name);
        await vi.waitFor(() => expect(queuedRetries(row.id)).toHaveLength(1));
        const [queued] = queuedRetries(row.id);
        expect(queued).toMatchObject({
          id: `${TEMPLATE_BUILD_RETRY_JOB}:${row.id}`,
          job: TEMPLATE_BUILD_RETRY_JOB,
          payload: {
            deploymentId: row.id,
            organizationId: project.organizationId,
            reason: "microvm-native",
          },
        });
        expect(queued.availableAt.getTime()).toBeGreaterThanOrEqual(
          before + TEMPLATE_BUILD_RETRY_DELAY_MS
        );
      } finally {
        await server.close();
      }
    });
  }

  postgresTest("queues a retry after a failed build in shadow mode", async ({ prisma }) => {
    const server = await builder(reply(500, { error: "pull failed" }));
    try {
      const project = await createProject(prisma, { workloadType: "MICROVM" });
      const row = await createDeployment(prisma, project);
      const result = await new TemplatePrebuildService(
        prisma,
        config({ url: server.url })
      ).prebuild({
        projectId: project.id,
        deploymentId: row.id,
        deploymentFriendlyId: row.friendlyId,
        imageReference: IMAGE,
        imageDigest: DIGEST,
      });

      expect(result.mode).toBe("shadow");
      await vi.waitFor(() => expect(queuedRetries(row.id)).toHaveLength(1));
    } finally {
      await server.close();
    }
  });

  // Catches: a named machine left without a template, which cannot start on compute, while the
  // deployment's own key was stored.
  postgresTest("queues a retry when only a named machine's build fails", async ({ prisma }) => {
    const machineImage = `${IMAGE}.coding-box@${DIGEST}`;
    const server = await builder((req, body, res) =>
      (JSON.parse(body).image === machineImage
        ? reply(500, { error: "pull failed" })
        : reply(201, { template_id: TEMPLATE_KEY }))(req, body, res)
    );
    try {
      const project = await createProject(prisma, {
        workloadType: "MICROVM",
        orgFlags: { [FEATURE_FLAG.computeTemplatePrebuildWait]: true },
      });
      const row = await createDeployment(prisma, project);
      const machineImages = [{ machineId: "coding-box", imageReference: machineImage }];
      await prisma.workerDeploymentMachine.createMany({
        data: machineImages.map((machine) => ({ ...machine, deploymentId: row.id })),
      });
      const workerId = await createWorker(prisma, row, [
        { machineConfig: { preset: "medium-1x", name: "coding-box" }, retryConfig: null },
      ]);

      const result = await new TemplatePrebuildService(
        prisma,
        config({ url: server.url })
      ).prebuild({
        projectId: project.id,
        deploymentId: row.id,
        deploymentFriendlyId: row.friendlyId,
        imageReference: IMAGE,
        imageDigest: DIGEST,
        workerId,
        machineImages,
      });

      expect(result.outcome).toBe("failed");
      await vi.waitFor(() => expect(queuedRetries(row.id)).toHaveLength(1));
    } finally {
      await server.close();
    }
  });

  postgresTest("queues nothing after a build that stored its key", async ({ prisma }) => {
    const server = await builder(reply(201, { template_id: TEMPLATE_KEY }));
    try {
      const project = await createProject(prisma, {
        workloadType: "MICROVM",
        orgFlags: { [FEATURE_FLAG.computeTemplatePrebuildWait]: true },
      });
      const row = await createDeployment(prisma, project);

      const result = await new TemplatePrebuildService(
        prisma,
        config({ url: server.url })
      ).prebuild({
        projectId: project.id,
        deploymentId: row.id,
        deploymentFriendlyId: row.friendlyId,
        imageReference: IMAGE,
        imageDigest: DIGEST,
      });
      await settle();

      expect(result.outcome).toBe("built");
      expect(queuedRetries(row.id)).toEqual([]);
    } finally {
      await server.close();
    }
  });

  postgresTest("queues a retry for a deploy sampled by the rollout", async ({ prisma }) => {
    const server = await builder(reply(500, { error: "pull failed" }));
    try {
      const project = await createProject(prisma);
      const row = await createDeployment(prisma, project);

      const result = await new TemplatePrebuildService(
        prisma,
        config({ url: server.url, shadowRolloutPct: 100 })
      ).prebuild({
        projectId: project.id,
        deploymentId: row.id,
        deploymentFriendlyId: row.friendlyId,
        imageReference: IMAGE,
        imageDigest: DIGEST,
      });
      expect(result).toEqual({ mode: "shadow", reason: "rollout" });
      await vi.waitFor(() => expect(queuedRetries(row.id)).toHaveLength(1));
    } finally {
      await server.close();
    }
  });
});

describe("retryBuild", () => {
  const PINNED = `${IMAGE}@${DIGEST}`;
  const payload = (row: { id: string }) => ({ deploymentId: row.id, reason: "compute-access" });

  async function retryCounts(metrics: ReturnType<typeof createInMemoryMetrics>) {
    const exported = await metrics.getMetrics();
    const retries = exported
      .at(-1)
      ?.scopeMetrics.flatMap((scope) => scope.metrics)
      .find((metric) => metric.descriptor.name === "deploy.template_prebuild.retries");
    return retries?.dataPoints.map(({ attributes, value }) => ({ attributes, value }));
  }

  postgresTest(
    "stores the key a build that outlived the deploy left behind",
    async ({ prisma }) => {
      const server = await builder(
        reply(200, { template_id: TEMPLATE_KEY, template_source: "mirror" })
      );
      const metrics = createInMemoryMetrics();
      try {
        const project = await createProject(prisma);
        const row = await createDeployment(prisma, project, {
          status: "DEPLOYED",
          imageReference: PINNED,
        });
        const service = new TemplatePrebuildService(
          prisma,
          config({ url: server.url }),
          undefined,
          templatePrebuildTelemetry(metrics.meter)
        );

        expect(await service.retryBuild(payload(row), 0)).toBe("already_there");
        expect(await storedTemplateKey(prisma, row.id)).toBe(TEMPLATE_KEY);
        expect(await retryCounts(metrics)).toEqual([
          {
            attributes: { outcome: "gave_up", attempt: TEMPLATE_BUILD_RETRY.maxAttempts },
            value: 0,
          },
          { attributes: { outcome: "already_there", attempt: 1 }, value: 1 },
        ]);
      } finally {
        await server.close();
        await metrics.shutdown();
      }
    }
  );

  postgresTest("stops without calling the builder once the key is stored", async ({ prisma }) => {
    const server = await builder(reply(201, { template_id: TEMPLATE_KEY }));
    try {
      const project = await createProject(prisma);
      const row = await createDeployment(prisma, project, {
        status: "DEPLOYED",
        imageReference: PINNED,
        templateKey: TEMPLATE_KEY,
      });
      const service = new TemplatePrebuildService(prisma, config({ url: server.url }));

      expect(await service.retryBuild(payload(row), 1)).toBe("skipped");
      expect(server.requests).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  for (const status of ["CANCELED", "FAILED"] as const) {
    postgresTest(`does not build a ${status} deployment`, async ({ prisma }) => {
      const server = await builder(reply(201, { template_id: TEMPLATE_KEY }));
      try {
        const project = await createProject(prisma);
        const row = await createDeployment(prisma, project, { status, imageReference: PINNED });
        const service = new TemplatePrebuildService(prisma, config({ url: server.url }));

        expect(await service.retryBuild(payload(row), 0)).toBe("not_live");
        expect(server.requests).toHaveLength(0);
        expect(await storedTemplateKey(prisma, row.id)).toBeNull();
      } finally {
        await server.close();
      }
    });
  }

  // Catches: a deploy whose build never succeeds retried forever, or dropped with no count for
  // the alert to fire on.
  postgresTest(
    "throws to retry while the build fails and gives up on the last attempt",
    async ({ prisma }) => {
      const server = await builder(reply(500, { error: "pull failed" }));
      const metrics = createInMemoryMetrics();
      try {
        const project = await createProject(prisma);
        const row = await createDeployment(prisma, project, {
          status: "DEPLOYED",
          imageReference: PINNED,
        });
        const service = new TemplatePrebuildService(
          prisma,
          config({ url: server.url }),
          undefined,
          templatePrebuildTelemetry(metrics.meter)
        );
        const last = TEMPLATE_BUILD_RETRY.maxAttempts - 1;

        await expect(service.retryBuild(payload(row), 0)).rejects.toMatchObject({
          logLevel: "info",
        });
        expect(await service.retryBuild(payload(row), last)).toBe("gave_up");
        expect(server.requests).toHaveLength(2);
        // gave_up lands on the series that started at 0, so the alert sees a step.
        expect(await retryCounts(metrics)).toEqual([
          { attributes: { outcome: "gave_up", attempt: last + 1 }, value: 1 },
          { attributes: { outcome: "failed", attempt: 1 }, value: 1 },
        ]);
      } finally {
        await server.close();
        await metrics.shutdown();
      }
    }
  );
});
