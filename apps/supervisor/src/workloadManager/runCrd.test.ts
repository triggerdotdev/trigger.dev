import { setTimeout } from "node:timers/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RunExecutionPolicy } from "@trigger.dev/core/v3";
import { generateFriendlyId, generateRunOpsIdV2 } from "@trigger.dev/core/v3/isomorphic";
import {
  RESTORE_LABEL,
  RunCrdWorkloadManager,
  RunnerRestoreInformer,
  SUSPEND_ANNOTATION,
  SUSPEND_RUN_ANNOTATION,
  SUSPEND_SUBMITTED_ANNOTATION,
  awaitRestoreOf,
  checkpointLocation,
  classifyRestoreFailure,
  coldStartState,
  startingColdStart,
  parseCheckpointLocation,
  pollDelayMs,
  publishedSuspend,
  restoreHeartbeat,
  reportTemplateKeyRefusal,
  restoreOutcome,
  runnerBodyFor,
  runnerStartFailure,
  settleRestoreFailure,
  suspendOutcome,
  type RestoreOutcomeReport,
} from "./runCrd.js";
import { runnerTokenSecretName } from "./tokenSecret.js";
import {
  ListWatch,
  type KubernetesObject,
  type ListPromise,
  type Watch,
} from "@kubernetes/client-node";
import type { K8sApi } from "../clients/kubernetes.js";
import { WorkloadNotCreatedError } from "./createErrors.js";
import { getRestoreRunnerId, getRunnerId } from "../util.js";
import type { WorkloadManagerCreateOptions } from "./types.js";

const createRunner = vi.fn();
const deleteRunner = vi.fn();
const getRunner = vi.fn();
const listRunners = vi.fn();
const patchObject = vi.fn();
const createSecret = vi.fn();
const deleteSecret = vi.fn();

vi.mock("../clients/kubernetes.js", () => ({
  createK8sApi: () => ({
    core: { createNamespacedSecret: createSecret, deleteNamespacedSecret: deleteSecret },
    custom: {
      createNamespacedCustomObject: createRunner,
      deleteNamespacedCustomObject: deleteRunner,
      getNamespacedCustomObject: getRunner,
      listNamespacedCustomObject: listRunners,
    },
    objects: { patch: patchObject },
  }),
}));

const meta = { name: "runner-abc123", namespace: "v4-runs", runtime: "container" } as const;

const TEMPLATE_KEY = "4f2b1c0e9d8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c3d2e1f0a9b8c7d6e5f4a3b2c";

function createOptions(
  overrides: Partial<WorkloadManagerCreateOptions> = {}
): WorkloadManagerCreateOptions {
  return {
    image: "registry.example.com/proj/worker:20260827.1@sha256:" + "0".repeat(64),
    machine: { name: "small-1x", cpu: 0.5, memory: 0.5, centsPerMs: 0 },
    version: "20260827.1",
    dequeuedAt: new Date("2026-08-27T03:00:00.000Z"),
    envId: "env_abc",
    envType: "PRODUCTION",
    orgId: "org_abc",
    projectId: "proj_abc",
    deploymentFriendlyId: "deployment_abc",
    deploymentVersion: "20260827.1",
    runId: "run_internal",
    runFriendlyId: "run_abc123",
    snapshotId: "snapshot_internal",
    snapshotFriendlyId: "snapshot_abc",
    ...overrides,
  };
}

/** The microvm lane creates a Runner only with a valid template key. */
function keyedOptions(overrides: Partial<WorkloadManagerCreateOptions> = {}) {
  return createOptions({ templateKey: TEMPLATE_KEY, ...overrides });
}

/**
 * The one spec field a cell chooses rather than derives from the run. Both values
 * are asserted because a hardcoded "container" passes a test that only asks for one.
 */
describe("runnerBodyFor carries the isolation lane it is given", () => {
  it.each(["container", "microvm"] as const)("asks for %s", (runtime) => {
    const body = runnerBodyFor(createOptions(), { ...meta, runtime });

    expect(body.spec.runtime).toBe(runtime);
  });

  it("leaves the task runtime alone, which is a different field", () => {
    const body = runnerBodyFor(createOptions({ runtime: "node-24" }), {
      ...meta,
      runtime: "microvm",
    });

    expect(body.spec.runtime).toBe("microvm");
    expect(body.spec.taskRuntime).toBe("node-24");
  });
});

/**
 * Asserted here because the type cannot: create() passes a variable, and
 * TypeScript's excess property check only applies to object literals.
 */
describe("runnerBodyFor sends only what the CRD declares", () => {
  it("takes only name and key from a wider token handle", () => {
    const body = runnerBodyFor(createOptions(), {
      ...meta,
      token: { name: "runner-abc123-token-deadbeef", key: "token", uid: "uid-not-in-the-crd" } as {
        name: string;
        key: string;
      },
    });

    expect(body.spec.deployment.token).toEqual({
      name: "runner-abc123-token-deadbeef",
      key: "token",
    });
  });

  it("omits the token entirely when there is none", () => {
    const body = runnerBodyFor(createOptions(), meta);

    expect(body.spec.deployment).not.toHaveProperty("token");
  });
});

describe("runnerBodyFor", () => {
  it("names the object after the runner and carries the required spec", () => {
    const body = runnerBodyFor(createOptions(), meta);

    expect(body.apiVersion).toBe("compute.trigger.dev/v1alpha1");
    expect(body.kind).toBe("Runner");
    expect(body.metadata).toEqual({ name: "runner-abc123", namespace: "v4-runs" });
    expect(body.spec.runtime).toBe("container");
    expect(body.spec.deployment).toEqual({
      friendlyID: "deployment_abc",
      version: "20260827.1",
    });
    expect(body.spec.owner).toEqual({
      envID: "env_abc",
      envType: "PRODUCTION",
      orgID: "org_abc",
      projectID: "proj_abc",
    });
  });

  // Stripping it here would submit a reference the API's tag-or-digest pattern
  // rejects, and two appliers would eventually both apply.
  it("sends the image reference as built, digest and all", () => {
    const opts = createOptions();
    expect(runnerBodyFor(opts, meta).spec.image).toBe(opts.image);
  });

  // The preset table is decimal gigabytes, and no integer count of binary MiB
  // equals a quarter of one.
  it("sends the preset's own figures in the preset's own units", () => {
    expect(runnerBodyFor(createOptions(), meta).spec.machine).toEqual({
      name: "small-1x",
      cpu: "0.5",
      memory: "0.5G",
    });

    const micro = createOptions({
      machine: { name: "micro", cpu: 0.25, memory: 0.25, centsPerMs: 0 },
    });
    expect(runnerBodyFor(micro, meta).spec.machine).toEqual({
      name: "micro",
      cpu: "0.25",
      memory: "0.25G",
    });
  });

  // The runner it creates goes on to serve however many later runs the
  // warm-start path hands it, so this run is the bootstrap and nothing more.
  it("puts the run that caused the runner in bootstrap", () => {
    expect(runnerBodyFor(createOptions(), meta).spec.bootstrap).toEqual({
      runFriendlyID: "run_abc123",
      snapshotFriendlyID: "snapshot_abc",
      dequeuedAt: "2026-08-27T03:00:00.000Z",
    });
  });

  // A credential in the spec is readable by anything holding get on the
  // resource and kept for as long as the object is.
  it("references the deployment token and never carries it", () => {
    const body = runnerBodyFor(createOptions({ deploymentToken: "tok_secret" }), {
      ...meta,
      token: { name: "deployment-token-deployment_abc", key: "token" },
    });

    expect(body.spec.deployment.token).toEqual({
      name: "deployment-token-deployment_abc",
      key: "token",
    });
    expect(JSON.stringify(body)).not.toContain("tok_secret");
  });

  // Catches: sandbox cold starts or restores being allowed to warm-start another run.
  it.each(["SANDBOX", "STANDARD", undefined] as const)(
    "sets single-use only for sandbox runs (executionMode=%s)",
    (executionMode) => {
      const opts = createOptions({
        annotations: {
          triggerSource: "api",
          triggerAction: "trigger",
          rootTriggerSource: "api",
          executionMode,
        },
      });
      for (const restore of [undefined, { snapshotID: "snap-abc", node: "node-a" }]) {
        const spec = runnerBodyFor(opts, { ...meta, restore }).spec;
        if (executionMode === "SANDBOX") {
          expect(spec.singleUse).toBe(true);
        } else {
          expect(spec).not.toHaveProperty("singleUse");
        }
      }
    }
  );

  it.each(["proxy", undefined] as const)(
    "keeps the VM network mode on cold starts and restores (%s)",
    (workloadNetwork) => {
      const opts = createOptions({ workloadNetwork });
      for (const restore of [undefined, { snapshotID: "snap-abc", node: "node-a" }]) {
        expect(
          runnerBodyFor(opts, { ...meta, runtime: "microvm", restore }).spec.networkPlugin
        ).toBe(workloadNetwork === "proxy" ? true : undefined);
      }
    }
  );

  // Catches: a restricted sandbox's VM created without the CNI label and interceptor restriction, or
  // keeping a PrivateLink punchthrough it must not have.
  it.each<[RunExecutionPolicy["network"], boolean]>([
    [{ allow: [] }, true],
    ["unrestricted", false],
  ])("restricts the VM only for a restricted policy (%j)", (network, restricted) => {
    const opts = createOptions({
      workloadNetwork: "proxy",
      hasPrivateLink: true,
      annotations: {
        triggerSource: "api",
        triggerAction: "trigger",
        rootTriggerSource: "api",
        executionMode: "SANDBOX",
        executionPolicy: { version: 1, rootKey: false, scopes: [], envVars: [], network },
      },
    });
    for (const restore of [undefined, { snapshotID: "snap-abc", node: "node-a" }]) {
      const spec = runnerBodyFor(opts, { ...meta, runtime: "microvm", restore }).spec;
      expect(spec.restrictedNetwork).toBe(restricted ? true : undefined);
      expect(spec.hasPrivateLink).toBe(restricted ? undefined : true);
    }
  });

  it("omits the token reference when no token was issued", () => {
    expect(runnerBodyFor(createOptions(), meta).spec.deployment).not.toHaveProperty("token");
  });

  // Empty is treated as neither bun nor a node version; a made-up default would
  // change which uid the container is pinned to.
  it("omits the task runtime rather than inventing one", () => {
    expect(runnerBodyFor(createOptions(), meta).spec).not.toHaveProperty("taskRuntime");
    expect(runnerBodyFor(createOptions({ runtime: "bun" }), meta).spec.taskRuntime).toBe("bun");
  });

  // Only the first value reaches a node selector, so the list would describe a
  // choice nothing makes.
  it("flattens each placement tag to its first value", () => {
    const opts = createOptions({
      placementTags: [
        { key: "pool", values: ["spot", "ondemand"] },
        { key: "zone", values: [] },
      ],
    });
    expect(runnerBodyFor(opts, meta).spec.placementTags).toEqual([
      { key: "pool", value: "spot" },
      { key: "zone", value: "" },
    ]);
  });

  it("omits placement tags when there are none", () => {
    expect(runnerBodyFor(createOptions(), meta).spec).not.toHaveProperty("placementTags");
    expect(runnerBodyFor(createOptions({ placementTags: [] }), meta).spec).not.toHaveProperty(
      "placementTags"
    );
  });

  it("names the previous attempt's runner only when there was one", () => {
    expect(
      runnerBodyFor(createOptions({ previousRunnerId: "runner-previous" }), meta).spec
        .previousRunner
    ).toBe("runner-previous");
    expect(runnerBodyFor(createOptions(), meta).spec).not.toHaveProperty("previousRunner");
  });

  it("drops a previous runner that is not a runner name", () => {
    for (const previousRunnerId of [
      "runner_first",
      "Runner-abc",
      "runner-abc/../x",
      "x".repeat(300),
    ]) {
      expect(runnerBodyFor(createOptions({ previousRunnerId }), meta).spec).not.toHaveProperty(
        "previousRunner"
      );
    }
  });

  // It decides node-pool affinity and tolerations for every run this runner
  // later serves, not only the one that started it.
  it("carries the scheduled flag derived from the bootstrap run's source", () => {
    const scheduled = createOptions({
      annotations: {
        triggerSource: "schedule",
        triggerAction: "trigger",
        rootTriggerSource: "schedule",
      },
    });
    expect(runnerBodyFor(scheduled, meta).spec.isScheduledRun).toBe(true);

    const api = createOptions({
      annotations: { triggerSource: "api", triggerAction: "trigger", rootTriggerSource: "api" },
    });
    expect(runnerBodyFor(api, meta).spec).not.toHaveProperty("isScheduledRun");
    expect(runnerBodyFor(createOptions(), meta).spec).not.toHaveProperty("isScheduledRun");
  });

  // Setting it where no policy exists flips the pod to default-deny with
  // nothing allowed, so it is an assertion rather than a hint.
  it("carries the private link flag only when set", () => {
    expect(runnerBodyFor(createOptions({ hasPrivateLink: true }), meta).spec.hasPrivateLink).toBe(
      true
    );
    expect(runnerBodyFor(createOptions(), meta).spec).not.toHaveProperty("hasPrivateLink");
  });

  // A resume is built from the same options, so its guest keeps the cap.
  it("carries bandwidth caps on a first run and a restore, and drops empty ones", () => {
    const restore = { snapshotID: "snap-1", node: "node-a" };
    const opts = createOptions({ bandwidth: { egress: "100M", ingress: "200M" } });
    for (const m of [meta, { ...meta, restore }]) {
      expect(runnerBodyFor(opts, m).spec.bandwidth).toEqual({ egress: "100M", ingress: "200M" });
    }
    expect(
      runnerBodyFor(createOptions({ bandwidth: { egress: "100M", ingress: "" } }), meta).spec
        .bandwidth
    ).toEqual({ egress: "100M" });
    expect(runnerBodyFor(createOptions({ bandwidth: {} }), meta).spec).not.toHaveProperty(
      "bandwidth"
    );
    expect(runnerBodyFor(createOptions(), meta).spec).not.toHaveProperty("bandwidth");
  });

  // The operator reads neither a trace context nor an attempt number (the attempt is
  // in the name), and an unread field drifts from reality unnoticed.
  it("sends nothing the operator does not read", () => {
    const opts = createOptions({
      nextAttemptNumber: 3,
      traceContext: { traceparent: "00-abc-def-01" },
      dequeueResponseMs: 12,
      pollingIntervalMs: 500,
      warmStartCheckMs: 3,
      runtime: "node-22",
    });
    const spec = runnerBodyFor(opts, meta).spec;

    expect(Object.keys(spec).sort()).toEqual(
      ["bootstrap", "deployment", "image", "machine", "owner", "runtime", "taskRuntime"].sort()
    );
  });
});

/**
 * A template key lets the operator start a microvm guest from a template. A key
 * the CRD would reject is never put on the Runner; create refuses the run instead.
 */
describe("runnerBodyFor carries a template key only where it can be used", () => {
  const microvm = { ...meta, runtime: "microvm" } as const;

  it("carries a valid key on the microvm lane, beside the image", () => {
    const opts = createOptions({ templateKey: TEMPLATE_KEY });
    const body = runnerBodyFor(opts, microvm);

    expect(body.spec.templateKey).toBe(TEMPLATE_KEY);
    expect(body.spec.image).toBe(opts.image);
  });

  it("leaves it off when the run has none", () => {
    expect(runnerBodyFor(createOptions(), microvm).spec).not.toHaveProperty("templateKey");
  });

  it("leaves it off on the container lane", () => {
    const body = runnerBodyFor(createOptions({ templateKey: TEMPLATE_KEY }), meta);

    expect(body.spec).not.toHaveProperty("templateKey");
  });

  // Strict field validation would fail the whole create on the CRD's pattern.
  it.each([
    ["uppercase", TEMPLATE_KEY.toUpperCase()],
    ["short", TEMPLATE_KEY.slice(1)],
    ["prefixed", `sha256:${TEMPLATE_KEY}`],
    ["empty", ""],
  ])("leaves a %s key off", (_, templateKey) => {
    const body = runnerBodyFor(createOptions({ templateKey }), microvm);

    expect(body.spec).not.toHaveProperty("templateKey");
  });

  it("carries it on a resume too", () => {
    const restore = { snapshotID: "6f1c2a9e-snap", node: "node-a" };
    const body = runnerBodyFor(createOptions({ templateKey: TEMPLATE_KEY }), {
      ...microvm,
      restore,
    });

    expect(body.spec.templateKey).toBe(TEMPLATE_KEY);
    expect(body.spec.restore).toEqual(restore);
  });
});

/**
 * A resume is the cold-start Runner plus the snapshot to restore from; the
 * operator adds nothing else to the pod for it, so nothing else may differ.
 */
describe("runnerBodyFor builds a resume", () => {
  const restore = { snapshotID: "6f1c2a9e-snap", node: "node-a" };

  it("names the snapshot to restore from and the node holding it", () => {
    const body = runnerBodyFor(createOptions(), { ...meta, runtime: "microvm", restore });

    expect(body.spec.restore).toEqual({ snapshotID: "6f1c2a9e-snap", node: "node-a" });
  });

  // The restore informer selects on this label and misses any resume without it.
  it("labels a resume, and only a resume, as a restore", () => {
    const resume = runnerBodyFor(createOptions(), { ...meta, runtime: "microvm", restore });
    const cold = runnerBodyFor(createOptions(), { ...meta, runtime: "microvm" });

    expect(resume.metadata.labels).toEqual({ [RESTORE_LABEL]: "true" });
    expect(cold.metadata).not.toHaveProperty("labels");
  });

  it("differs from a cold start only by the restore", () => {
    const cold = runnerBodyFor(createOptions(), { ...meta, runtime: "microvm" });
    const { restore: _, ...resume } = runnerBodyFor(createOptions(), {
      ...meta,
      runtime: "microvm",
      restore,
    }).spec;

    expect(resume).toEqual(cold.spec);
  });

  // A retried restore must collide with the first rather than restore twice,
  // and the name has to pass as a Runner name and seed a legal Secret name.
  it("is named from the checkpoint, legally for the Runner and its token", () => {
    const DNS1123 = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
    const run = generateFriendlyId("run");
    const checkpoint = generateFriendlyId("checkpoint");

    const name = getRestoreRunnerId(run, checkpoint);
    expect(name).toBe(getRestoreRunnerId(run, checkpoint));
    expect(name).not.toBe(getRestoreRunnerId(run, generateFriendlyId("checkpoint")));
    expect(name).not.toBe(getRunnerId(run));
    expect(name).toMatch(DNS1123);
    expect(runnerTokenSecretName(name, "tok")).toMatch(DNS1123);
  });

  // Catches: a runner or restore name built from a shard-m version-2 run id that is not a legal pod name.
  it("names runners and restores of a shard-m version-2 run legally for a pod", () => {
    const POD_NAME = /^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;
    const run = `run_${generateRunOpsIdV2("m")}`;

    for (const name of [
      getRunnerId(run, 1),
      getRunnerId(run, 3),
      getRestoreRunnerId(run, generateFriendlyId("checkpoint")),
    ]) {
      expect(name).toMatch(POD_NAME);
      expect(name.length).toBeLessThanOrEqual(63);
    }
  });
});

describe("runnerTokenSecretName", () => {
  /** What the API server enforces on a Secret name. */
  const DNS1123 = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/;

  it("derives one name per runner, so no two runners share a Secret", () => {
    expect(runnerTokenSecretName("runner-abc123", "tok")).toBe(
      runnerTokenSecretName("runner-abc123", "tok")
    );
    // The point of the whole scheme: a second runner on the same deployment
    // token gets its own object, so nothing can be collected from under it.
    expect(runnerTokenSecretName("runner-abc123", "tok")).not.toBe(
      runnerTokenSecretName("runner-def456", "tok")
    );
  });

  it("does not repeat a digest across runners holding the same token", () => {
    const digestOf = (name: string) => name.split("-token-")[1];
    // Mixed with the runner id, so a listing cannot say which runners share a
    // deployment token.
    expect(digestOf(runnerTokenSecretName("runner-abc123", "tok"))).not.toBe(
      digestOf(runnerTokenSecretName("runner-def456", "tok"))
    );
  });

  it("separates attempts of the same run", () => {
    expect(runnerTokenSecretName(getRunnerId("run_abc123"), "tok")).not.toBe(
      runnerTokenSecretName(getRunnerId("run_abc123", 2), "tok")
    );
  });

  it("is a legal Secret name for a real runner id", () => {
    const name = runnerTokenSecretName(getRunnerId(generateFriendlyId("run")), "tok");
    expect(name).toMatch(DNS1123);
    expect(name).not.toContain("_");
  });

  it("lowercases, because a Secret name is a DNS subdomain", () => {
    expect(runnerTokenSecretName("Runner-ABC123", "tok")).toMatch(DNS1123);
  });

  it("changes when the token does, because the Secret is immutable", () => {
    expect(runnerTokenSecretName("runner-abc123", "before")).not.toBe(
      runnerTokenSecretName("runner-abc123", "after")
    );
  });
});

/**
 * Every create-option field either changes the Runner `runnerBodyFor` builds or is
 * in RUN_CRD_EXCLUDED with a reason, so an optional field the type checker accepts
 * cannot be silently dropped. Checked by probing behaviour rather than scanning
 * source, which a comment or an unrelated `opts.<field>` reference would fool.
 */
describe("run-crd carries every shared create-option or excludes it on purpose", () => {
  /** Every key of WorkloadManagerCreateOptions; KEYS_ARE_EXHAUSTIVE fails to compile otherwise. */
  const CREATE_OPTION_KEYS = [
    "image",
    "templateKey",
    "machine",
    "version",
    "nextAttemptNumber",
    "dequeuedAt",
    "placementTags",
    "previousRunnerId",
    "dequeueResponseMs",
    "pollingIntervalMs",
    "warmStartCheckMs",
    "envId",
    "envType",
    "orgId",
    "projectId",
    "deploymentFriendlyId",
    "deploymentVersion",
    "runtime",
    "deploymentToken",
    "workloadNetwork",
    "runId",
    "runFriendlyId",
    "snapshotId",
    "snapshotFriendlyId",
    "traceContext",
    "annotations",
    "hasPrivateLink",
    "bandwidth",
  ] as const satisfies readonly (keyof WorkloadManagerCreateOptions)[];

  type ListedKey = (typeof CREATE_OPTION_KEYS)[number];
  type MissingKey = Exclude<keyof WorkloadManagerCreateOptions, ListedKey>;
  const KEYS_ARE_EXHAUSTIVE: [MissingKey] extends [never] ? true : ["unlisted keys", MissingKey] =
    true;

  /**
   * Fields that do not change the spec, each with its reason. Some still shape
   * creation by another route, such as the runner's name or its token Secret.
   */
  const RUN_CRD_EXCLUDED: Partial<Record<ListedKey, string>> = {
    nextAttemptNumber:
      "Not a spec field: it selects the runner's name via getRunnerId, so the attempt lives in the object's name rather than in the spec runnerBodyFor builds.",
    deploymentToken:
      "Not a spec field: it is written to a per-runner Secret and referenced by name (deployment.token), so the raw token is never a value in the spec.",
    snapshotId: "Internal id; the bootstrap snapshot is identified by its friendly id.",
    runId: "Internal id; the runner is named for, and reported against, the run's friendly id.",
    version: "The deployment version is carried instead; nothing reads this alias.",
    traceContext:
      "Span context for the pod path's own emission; runnerBodyFor does not build it in.",
    dequeueResponseMs: "Producer-side timing for the wide event; not built into the Runner.",
    pollingIntervalMs: "Producer-side timing for the wide event; not built into the Runner.",
    warmStartCheckMs: "Producer-side timing for the wide event; not built into the Runner.",
  };

  /**
   * A non-baseline value per field: a built-in field changes the Runner, an ignored
   * one leaves it identical. Total over the keys, so a new option needs a probe.
   */
  const PROBES: Record<ListedKey, Partial<WorkloadManagerCreateOptions>> = {
    image: { image: `registry.example.com/other/worker:2@sha256:${"1".repeat(64)}` },
    templateKey: { templateKey: TEMPLATE_KEY },
    machine: { machine: { name: "micro", cpu: 0.25, memory: 0.25, centsPerMs: 0 } },
    version: { version: "99.9.9" },
    nextAttemptNumber: { nextAttemptNumber: 5 },
    dequeuedAt: { dequeuedAt: new Date("2026-01-01T00:00:00.000Z") },
    placementTags: { placementTags: [{ key: "pool", values: ["spot"] }] },
    previousRunnerId: { previousRunnerId: "runner-previous" },
    dequeueResponseMs: { dequeueResponseMs: 999 },
    pollingIntervalMs: { pollingIntervalMs: 999 },
    warmStartCheckMs: { warmStartCheckMs: 999 },
    envId: { envId: "env_other" },
    envType: { envType: "STAGING" },
    orgId: { orgId: "org_other" },
    projectId: { projectId: "proj_other" },
    deploymentFriendlyId: { deploymentFriendlyId: "deployment_other" },
    deploymentVersion: { deploymentVersion: "99.9.9" },
    runtime: { runtime: "bun" },
    deploymentToken: { deploymentToken: "tok_probe" },
    workloadNetwork: { workloadNetwork: "proxy" },
    runId: { runId: "run_other_internal" },
    runFriendlyId: { runFriendlyId: "run_other" },
    snapshotId: { snapshotId: "snapshot_other_internal" },
    snapshotFriendlyId: { snapshotFriendlyId: "snapshot_other" },
    traceContext: { traceContext: { traceparent: "00-probe-probe-01" } },
    annotations: {
      annotations: {
        triggerSource: "schedule",
        triggerAction: "trigger",
        rootTriggerSource: "schedule",
      },
    },
    hasPrivateLink: { hasPrivateLink: true },
    bandwidth: { bandwidth: { egress: "100M" } },
  };

  const excluded = new Set(Object.keys(RUN_CRD_EXCLUDED) as ListedKey[]);
  // The microvm lane carries a superset of what the container lane does.
  const probeMeta = { ...meta, runtime: "microvm" } as const;
  const baseline = JSON.stringify(runnerBodyFor(createOptions(), probeMeta));

  /** True when setting the field's probe changes the Runner runnerBodyFor builds. */
  function changesRunner(field: ListedKey): boolean {
    return JSON.stringify(runnerBodyFor(createOptions(PROBES[field]), probeMeta)) !== baseline;
  }

  it("lists every create option, so a new field cannot slip past this test", () => {
    // Fails to compile, not just at runtime, when a key is missing above.
    expect(KEYS_ARE_EXHAUSTIVE).toBe(true);
  });

  it("gives each field a probe that sets only that field", () => {
    // changesRunner reports any difference, so a probe touching a second option
    // could pass without its own field being built in.
    for (const field of CREATE_OPTION_KEYS) {
      expect(Object.keys(PROBES[field]), `PROBES.${field} must set only ${field}`).toEqual([field]);
    }
  });

  it("builds every non-excluded create option into the Runner", () => {
    const dropped = CREATE_OPTION_KEYS.filter((f) => !excluded.has(f) && !changesRunner(f));
    expect(
      dropped,
      `runnerBodyFor ignores create-options it neither builds in nor excludes: ${
        dropped.join(", ") || "(none)"
      }. Build each into the Runner, or declare it in RUN_CRD_EXCLUDED with a reason. ` +
        `Optionality is not an excuse for a silent drop.`
    ).toEqual([]);
  });

  it("excludes only options the Runner genuinely does not carry", () => {
    // An excluded field that changes the Runner means the exclusion is a lie:
    // the field is built in after all and its reason is stale.
    const carried = [...excluded].filter((f) => changesRunner(f)).sort();
    expect(
      carried,
      `RUN_CRD_EXCLUDED lists options runnerBodyFor does build in: ${carried.join(", ")}`
    ).toEqual([]);
  });
});

describe("RunCrdWorkloadManager.create", () => {
  const SETTLE_MS = 20;
  const manager = (releaseUnstartedRuns?: boolean) =>
    new RunCrdWorkloadManager({
      workloadApiProtocol: "http",
      workloadApiPort: 8020,
      namespace: "v4-runs",
      nodeName: "node-a",
      runtime: "microvm",
      releaseUnstartedRuns,
      tokenSecretSettleMs: SETTLE_MS,
    });

  beforeEach(() => {
    createRunner.mockReset();
    createRunner.mockResolvedValue({ metadata: { uid: "uid-created" } });
    getRunner.mockReset();
    deleteRunner.mockReset();
    deleteRunner.mockResolvedValue({});
    createSecret.mockReset();
    createSecret.mockResolvedValue({ metadata: { uid: "uid-secret" } });
    deleteSecret.mockReset();
    deleteSecret.mockResolvedValue({});
    patchObject.mockReset();
    patchObject.mockResolvedValue({});
  });

  // keyedOptions() is dequeued at 03:00:00, so the default is an earlier delivery.
  const inTheWay = (snapshotFriendlyID: string, dequeuedAt?: string, token?: string) => ({
    metadata: { name: "runner-abc123", uid: "uid-existing" },
    spec: {
      ...(token ? { deployment: { token: { name: token, key: "token" } } } : {}),
      bootstrap: {
        runFriendlyID: "run_abc123",
        snapshotFriendlyID,
        dequeuedAt: dequeuedAt ?? "2026-08-27T02:59:00.000Z",
      },
    },
  });

  it("submits the deployment's template key with a cold start", async () => {
    await manager().create(keyedOptions());

    const { body } = createRunner.mock.calls[0]![0];
    expect(body.spec.templateKey).toBe(TEMPLATE_KEY);
  });

  describe("the token Secret after a failed create", () => {
    const SECRET = runnerTokenSecretName("runner-abc123", "tok_secret");
    const withToken = () => keyedOptions({ deploymentToken: "tok_secret" });
    const taken = (token?: string) => inTheWay("snapshot_abc", "2026-08-27T03:00:00.000Z", token);

    beforeEach(() => {
      createSecret.mockReset();
      createSecret.mockResolvedValue({ metadata: { uid: "uid-secret", resourceVersion: "7" } });
      deleteSecret.mockReset();
      deleteSecret.mockResolvedValue({});
      patchObject.mockReset();
      patchObject.mockResolvedValue({});
    });

    it("is adopted by the Runner that took the name when it references the Secret", async () => {
      createRunner.mockRejectedValue({ code: 409 });
      getRunner.mockResolvedValue(taken(SECRET));

      await manager().create(withToken());

      expect(deleteSecret).not.toHaveBeenCalled();
      const [object] = patchObject.mock.calls[0]!;
      expect(object.metadata).toMatchObject({
        name: SECRET,
        ownerReferences: [expect.objectContaining({ kind: "Runner", uid: "uid-existing" })],
      });
    });

    it.each([
      ["another Secret", "runner-abc123-token-other"],
      ["no Secret", undefined],
    ])("is deleted when the Runner that took the name references %s", async (_, token) => {
      createRunner.mockRejectedValue({ code: 409 });
      getRunner.mockResolvedValue(taken(token));

      await manager().create(withToken());

      expect(deleteSecret).toHaveBeenCalledWith(
        expect.objectContaining({
          body: { preconditions: { uid: "uid-secret", resourceVersion: "7" } },
        })
      );
      expect(patchObject).not.toHaveBeenCalled();
    });

    it.each([
      ["a refusal", { code: 422 }],
      ["a lost answer", new Error("socket hang up")],
    ])("is deleted later when no Runner shows, whatever failed the create: %s", async (_, err) => {
      createRunner.mockRejectedValue(err);
      getRunner.mockRejectedValue({ code: 404 });

      await expect(manager().create(withToken())).rejects.toBe(err);

      expect(deleteSecret).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(deleteSecret).toHaveBeenCalled());
      expect(deleteSecret).toHaveBeenCalledWith(
        expect.objectContaining({
          body: { preconditions: { uid: "uid-secret", resourceVersion: "7" } },
        })
      );
      expect(patchObject).not.toHaveBeenCalled();
    });

    it("takes the second look after the delay it was given", async () => {
      createRunner.mockRejectedValue({ code: 422 });
      getRunner.mockRejectedValue({ code: 404 });
      const slow = new RunCrdWorkloadManager({
        workloadApiProtocol: "http",
        workloadApiPort: 8020,
        namespace: "v4-runs",
        nodeName: "node-a",
        runtime: "microvm",
        tokenSecretSettleMs: 5 * SETTLE_MS,
      });

      await expect(slow.create(withToken())).rejects.toMatchObject({ code: 422 });

      await setTimeout(2 * SETTLE_MS);
      expect(deleteSecret).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(deleteSecret).toHaveBeenCalled());
    });

    it("is adopted later by the Runner a lost create committed after the first look", async () => {
      const lost = new Error("socket hang up");
      createRunner.mockRejectedValue(lost);
      getRunner.mockRejectedValueOnce({ code: 404 }).mockResolvedValue(taken(SECRET));

      await expect(manager().create(withToken())).rejects.toBe(lost);

      await vi.waitFor(() => expect(patchObject).toHaveBeenCalled());
      expect(deleteSecret).not.toHaveBeenCalled();
    });

    it("is deleted later when the Runner that appeared references another Secret", async () => {
      createRunner.mockRejectedValue({ code: 429 });
      getRunner
        .mockRejectedValueOnce({ code: 404 })
        .mockResolvedValue(taken("runner-abc123-token-other"));

      await expect(manager().create(withToken())).rejects.toMatchObject({ code: 429 });

      await vi.waitFor(() => expect(deleteSecret).toHaveBeenCalled());
      expect(patchObject).not.toHaveBeenCalled();
    });

    it("is adopted later when an unclear error first shows a Runner of another Secret", async () => {
      const lost = new Error("socket hang up");
      createRunner.mockRejectedValue(lost);
      getRunner
        .mockResolvedValueOnce(taken("runner-abc123-token-other"))
        .mockResolvedValue(taken(SECRET));

      await expect(manager().create(withToken())).rejects.toBe(lost);

      expect(deleteSecret).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(patchObject).toHaveBeenCalled());
      expect(deleteSecret).not.toHaveBeenCalled();
    });

    it("is looked at again when its Runner cannot be read at first, and adopted then", async () => {
      createRunner.mockRejectedValue({ code: 503 });
      getRunner.mockRejectedValueOnce({ code: 500 }).mockResolvedValue(taken(SECRET));

      await expect(manager().create(withToken())).rejects.toMatchObject({ code: 503 });

      await vi.waitFor(() => expect(patchObject).toHaveBeenCalled());
      expect(deleteSecret).not.toHaveBeenCalled();
    });

    it("is kept when its Runner cannot be read at the second look either", async () => {
      createRunner.mockRejectedValue({ code: 422 });
      getRunner.mockRejectedValue({ code: 500 });

      await expect(manager().create(withToken())).rejects.toMatchObject({ code: 422 });

      await vi.waitFor(() => expect(getRunner).toHaveBeenCalledTimes(2));
      await setTimeout(3 * SETTLE_MS);
      expect(getRunner).toHaveBeenCalledTimes(2);
      expect(deleteSecret).not.toHaveBeenCalled();
      expect(patchObject).not.toHaveBeenCalled();
    });

    it("is written again, owned, when a redelivery finds the Secret it reused gone", async () => {
      createSecret
        .mockRejectedValueOnce({ code: 409 })
        .mockResolvedValueOnce({ metadata: { uid: "uid-again" } });
      patchObject.mockRejectedValueOnce({ code: 404 });

      await manager().create(withToken());

      expect(patchObject).toHaveBeenCalledTimes(1);
      const [{ body }] = createSecret.mock.calls[1]!;
      expect(body.metadata).toMatchObject({
        name: SECRET,
        ownerReferences: [expect.objectContaining({ kind: "Runner", uid: "uid-created" })],
      });
      expect(body.stringData).toEqual({ token: "tok_secret" });
      expect(deleteSecret).not.toHaveBeenCalled();
    });

    it("gives up adoption when the patch fails otherwise", async () => {
      patchObject.mockRejectedValueOnce({ code: 500 });

      await manager().create(withToken());

      expect(createSecret).toHaveBeenCalledTimes(1);
      expect(patchObject).toHaveBeenCalledTimes(1);
    });

    it("does not write the Secret again when a settle look finds it gone at adoption", async () => {
      createRunner.mockRejectedValue({ code: 409 });
      getRunner.mockResolvedValue(taken(SECRET));
      patchObject.mockRejectedValueOnce({ code: 404 });

      await manager().create(withToken());

      expect(createSecret).toHaveBeenCalledTimes(1);
      expect(patchObject).toHaveBeenCalledTimes(1);
    });

    it("deletes each attempt's own Secret when a replacement is raced as well", async () => {
      createSecret
        .mockResolvedValueOnce({ metadata: { uid: "uid-secret-1" } })
        .mockResolvedValueOnce({ metadata: { uid: "uid-secret-2" } });
      createRunner.mockRejectedValue({ code: 409 });
      const stale = inTheWay("snapshot_earlier", undefined, "runner-abc123-token-other");
      getRunner
        .mockResolvedValueOnce(stale)
        .mockResolvedValueOnce(stale)
        .mockResolvedValue(taken("runner-abc123-token-raced"));

      await manager().create(withToken());

      expect(deleteRunner).toHaveBeenCalledTimes(1);
      expect(deleteSecret.mock.calls.map(([{ body }]) => body.preconditions.uid)).toEqual([
        "uid-secret-1",
        "uid-secret-2",
      ]);
    });

    it("carries on when the API refuses the delete of a Secret adopted or replaced meanwhile", async () => {
      createRunner.mockRejectedValue({ code: 409 });
      getRunner.mockResolvedValue(taken("runner-abc123-token-other"));
      deleteSecret.mockRejectedValue({ code: 409 });

      await manager().create(withToken());

      expect(deleteSecret).toHaveBeenCalledTimes(1);
    });

    it("is left alone when an earlier delivery wrote it, whatever refused the create", async () => {
      createSecret.mockRejectedValue({ code: 409 });
      createRunner.mockRejectedValue({ code: 422 });

      await expect(manager().create(withToken())).rejects.toMatchObject({ code: 422 });

      expect(getRunner).not.toHaveBeenCalled();
      expect(deleteSecret).not.toHaveBeenCalled();
    });
  });

  it.each([
    ["no", undefined, "TemplateKeyMissing"],
    ["a malformed", TEMPLATE_KEY.toUpperCase(), "TemplateKeyMalformed"],
  ])("creates no Runner for a cold start with %s template key", async (_, templateKey, reason) => {
    await expect(manager().create(createOptions({ templateKey }))).rejects.toThrow(reason);
    expect(createRunner).not.toHaveBeenCalled();
  });

  // The platform requeued an earlier delivery that never started the attempt.
  it("replaces a Runner an earlier delivery left, guarded by its uid", async () => {
    createRunner
      .mockRejectedValueOnce({ code: 409 })
      .mockResolvedValueOnce({ metadata: { uid: "uid-recreated" } });
    getRunner.mockResolvedValue(inTheWay("snapshot_earlier"));

    await manager().create(keyedOptions());

    expect(deleteRunner).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "runner-abc123",
        body: { preconditions: { uid: "uid-existing" } },
      })
    );
    expect(createRunner).toHaveBeenCalledTimes(2);
  });

  // The first create found the old Runner's Secret, which the collector takes with it.
  it("gives the replacement a token Secret of its own", async () => {
    createRunner
      .mockRejectedValueOnce({ code: 409 })
      .mockResolvedValueOnce({ metadata: { uid: "uid-recreated" } });
    getRunner.mockResolvedValue(inTheWay("snapshot_earlier"));

    await manager().create(keyedOptions({ deploymentToken: "tok" }));

    const [first, second] = createRunner.mock.calls.map(
      ([{ body }]) => body.spec.deployment.token.name
    );
    expect(second).not.toBe(first);
  });

  it("leaves a Runner this delivery already made", async () => {
    createRunner.mockRejectedValueOnce({ code: 409 });
    getRunner.mockResolvedValue(inTheWay("snapshot_abc"));

    await manager().create(keyedOptions());

    expect(deleteRunner).not.toHaveBeenCalled();
    expect(createRunner).toHaveBeenCalledTimes(1);
  });

  // A delivery held up past the requeue must not remove the one that followed it.
  it.each([
    ["a later delivery", "2026-08-27T03:01:00.000Z"],
    ["a delivery dequeued at the same time", "2026-08-27T03:00:00.000Z"],
    ["a delivery of unknown order", ""],
  ])("leaves a Runner from %s and fails as stale", async (_, dequeuedAt) => {
    createRunner.mockRejectedValueOnce({ code: 409 });
    getRunner.mockResolvedValue(inTheWay("snapshot_later", dequeuedAt));

    await expect(manager().create(keyedOptions())).rejects.toThrow("stale");
    expect(deleteRunner).not.toHaveBeenCalled();
    expect(createRunner).toHaveBeenCalledTimes(1);
  });

  // Another delivery of this snapshot made the replacement in the gap.
  it("accepts a replacement for this snapshot that another delivery made first", async () => {
    createRunner.mockRejectedValue({ code: 409 });
    getRunner
      .mockResolvedValueOnce(inTheWay("snapshot_earlier"))
      .mockResolvedValueOnce(inTheWay("snapshot_abc", "2026-08-27T03:00:00.000Z"));

    await manager().create(keyedOptions());

    expect(createRunner).toHaveBeenCalledTimes(2);
  });

  it("replaces it only once per delivery", async () => {
    createRunner.mockRejectedValue({ code: 409 });
    getRunner.mockResolvedValue(inTheWay("snapshot_earlier"));

    await expect(manager().create(keyedOptions())).rejects.toThrow("still in the way");
    expect(createRunner).toHaveBeenCalledTimes(2);
  });

  it("creates again when the Runner went between the create and the read", async () => {
    createRunner.mockRejectedValueOnce({ code: 409 });
    getRunner.mockRejectedValue({ code: 404 });

    await manager().create(keyedOptions());

    expect(deleteRunner).not.toHaveBeenCalled();
    expect(createRunner).toHaveBeenCalledTimes(2);
  });

  const apiError = (code: number, message = "refused") => ({
    code,
    body: JSON.stringify({ kind: "Status", code, message }),
  });
  const withToken = keyedOptions({ deploymentToken: "tok" });

  it.each([
    ["off", false],
    ["unset", undefined],
  ])("rethrows a refused Runner create as it is with the option %s", async (_, flag) => {
    const failure = apiError(422);
    createRunner.mockRejectedValueOnce(failure);

    await expect(manager(flag).create(keyedOptions())).rejects.toBe(failure);
    expect(createRunner).toHaveBeenCalledTimes(1);
  });

  it("rethrows a refused token Secret create as it is with the option off", async () => {
    const failure = apiError(403);
    createSecret.mockRejectedValueOnce(failure);

    await expect(manager(false).create(withToken)).rejects.toBe(failure);
    expect(createRunner).not.toHaveBeenCalled();
  });

  describe("with releases on", () => {
    it("reports a Runner create the API refused as not created", async () => {
      createRunner.mockRejectedValueOnce(apiError(422, "spec.machine: Unsupported value"));

      const failed = manager(true).create(keyedOptions());

      await expect(failed).rejects.toBeInstanceOf(WorkloadNotCreatedError);
      await expect(failed).rejects.toMatchObject({ message: "spec.machine: Unsupported value" });
      expect(createRunner).toHaveBeenCalledTimes(1);
      expect(getRunner).not.toHaveBeenCalled();
    });

    it("releases the token Secret of a refused create", async () => {
      createRunner.mockRejectedValueOnce(apiError(422));

      await expect(manager(true).create(withToken)).rejects.toThrow(WorkloadNotCreatedError);

      expect(createSecret).toHaveBeenCalledTimes(1);
      expect(deleteSecret).toHaveBeenCalledTimes(1);
    });

    it("reports a refused token Secret create as not created, with nothing to delete", async () => {
      createSecret.mockRejectedValueOnce(apiError(403, "secrets is forbidden"));

      const failed = manager(true).create(withToken);

      await expect(failed).rejects.toBeInstanceOf(WorkloadNotCreatedError);
      await expect(failed).rejects.toMatchObject({ message: "secrets is forbidden" });
      expect(createRunner).not.toHaveBeenCalled();
      expect(deleteSecret).not.toHaveBeenCalled();
    });

    it("keeps the token Secret a redrive found, which it did not create", async () => {
      createSecret.mockRejectedValueOnce({ code: 409 });
      createRunner.mockRejectedValueOnce(apiError(422));

      await expect(manager(true).create(withToken)).rejects.toThrow(WorkloadNotCreatedError);

      expect(deleteSecret).not.toHaveBeenCalled();
    });

    it("rethrows a Runner create that failed with 500 as it is", async () => {
      const failure = apiError(500);
      createRunner.mockRejectedValueOnce(failure);

      await expect(manager(true).create(keyedOptions())).rejects.toBe(failure);
      expect(createRunner).toHaveBeenCalledTimes(1);
    });

    it("rethrows a token Secret create that failed with 500 as it is", async () => {
      const failure = apiError(500);
      createSecret.mockRejectedValueOnce(failure);

      await expect(manager(true).create(withToken)).rejects.toBe(failure);
      expect(createRunner).not.toHaveBeenCalled();
    });

    it("reports a refused replacement as not created, with both attempts' token Secrets deleted", async () => {
      createRunner.mockRejectedValueOnce({ code: 409 }).mockRejectedValueOnce(apiError(403));
      createSecret
        .mockResolvedValueOnce({ metadata: { uid: "uid-secret-1" } })
        .mockResolvedValueOnce({ metadata: { uid: "uid-secret-2" } });
      getRunner.mockResolvedValue(inTheWay("snapshot_earlier"));

      await expect(manager(true).create(withToken)).rejects.toThrow(WorkloadNotCreatedError);

      expect(deleteRunner).toHaveBeenCalledTimes(1);
      expect(createRunner).toHaveBeenCalledTimes(2);
      const [first, second] = createSecret.mock.calls.map(([{ body }]) => body.metadata.name);
      const deleted = deleteSecret.mock.calls.map(([{ name, body }]) => [
        name,
        body.preconditions.uid,
      ]);
      expect(deleted).toEqual([
        [first, "uid-secret-1"],
        [second, "uid-secret-2"],
      ]);
    });

    it("does not wrap a template key refusal", async () => {
      const failed = manager(true).create(createOptions({ templateKey: undefined }));

      await expect(failed).rejects.toThrow("TemplateKeyMissing");
      await expect(failed).rejects.not.toBeInstanceOf(WorkloadNotCreatedError);
    });
  });
});

describe("RunCrdWorkloadManager.restore", () => {
  const checkpoint = { id: "checkpoint_abc", location: "node-a/6f1c2a9e-snap" };

  function manager(runtime: "container" | "microvm" = "microvm", releaseUnstartedRuns?: boolean) {
    return new RunCrdWorkloadManager({
      workloadApiProtocol: "http",
      workloadApiPort: 8020,
      namespace: "v4-runs",
      nodeName: "node-a",
      runtime,
      releaseUnstartedRuns,
    });
  }

  beforeEach(() => {
    createRunner.mockReset();
    createRunner.mockResolvedValue({ metadata: { uid: "uid-created" } });
    getRunner.mockReset();
    deleteRunner.mockReset();
    deleteRunner.mockResolvedValue({});
    createSecret.mockReset();
    patchObject.mockReset();
    patchObject.mockResolvedValue({});
  });

  function existing(
    phase: string | undefined,
    restore = { snapshotID: "6f1c2a9e-snap", node: "node-a" }
  ) {
    return {
      metadata: { name: "runner-abc123", uid: "uid-existing" },
      spec: { restore },
      status: phase ? { phase } : undefined,
    };
  }

  it("creates a Runner named from the checkpoint that restores its location", async () => {
    await expect(manager().restore(keyedOptions(), checkpoint)).resolves.toEqual({
      runnerId: getRestoreRunnerId("run_abc123", "checkpoint_abc"),
      uid: "uid-created",
    });

    const { body } = createRunner.mock.calls[0]![0];
    expect(body.metadata.name).toBe(getRestoreRunnerId("run_abc123", "checkpoint_abc"));
    expect(body.spec.restore).toEqual({ snapshotID: "6f1c2a9e-snap", node: "node-a" });
  });

  it("reports a refused resume create as not created, with releases on", async () => {
    createRunner.mockRejectedValueOnce({ code: 422 });

    await expect(
      manager("microvm", true).restore(keyedOptions(), checkpoint)
    ).rejects.toBeInstanceOf(WorkloadNotCreatedError);
  });

  it("creates no resume without a template key", async () => {
    await expect(manager().restore(createOptions(), checkpoint)).rejects.toThrow(
      "TemplateKeyMissing"
    );
    expect(createRunner).not.toHaveBeenCalled();
  });

  it("submits the deployment's template key with the restore", async () => {
    await manager().restore(keyedOptions(), checkpoint);

    const { body } = createRunner.mock.calls[0]![0];
    expect(body.spec.templateKey).toBe(TEMPLATE_KEY);
    expect(body.spec.restore).toEqual({ snapshotID: "6f1c2a9e-snap", node: "node-a" });
  });

  // The operator pins the resume to that node while the snapshot is only there.
  it("refuses a location that names no node, before creating anything", async () => {
    await expect(
      manager().restore(keyedOptions(), { ...checkpoint, location: "6f1c2a9e-snap" })
    ).rejects.toThrow("is not <node>/<snapshot>");
    expect(createRunner).not.toHaveBeenCalled();
  });

  it.each([undefined, "Pending", "Restoring", "Running"])(
    "leaves a resume already in the way while it is %s",
    async (phase) => {
      createRunner.mockRejectedValue({ code: 409 });
      getRunner.mockResolvedValue(existing(phase));

      await expect(manager().restore(keyedOptions(), checkpoint)).resolves.toEqual({
        runnerId: getRestoreRunnerId("run_abc123", "checkpoint_abc"),
        uid: "uid-existing",
      });
      expect(getRunner).toHaveBeenCalledWith(
        expect.objectContaining({ name: getRestoreRunnerId("run_abc123", "checkpoint_abc") })
      );
    }
  );

  // Held for the operator's TTL, it will never resume the guest. A Succeeded one
  // is replaced too: a redelivery means its guest exited without continuing the run.
  it.each(["Failed", "Succeeded"])(
    "replaces a resume in the way that has %s, guarded by its uid",
    async (phase) => {
      createRunner
        .mockRejectedValueOnce({ code: 409 })
        .mockResolvedValueOnce({ metadata: { uid: "uid-recreated" } });
      getRunner.mockResolvedValue(existing(phase));

      await expect(manager().restore(keyedOptions(), checkpoint)).resolves.toEqual({
        runnerId: getRestoreRunnerId("run_abc123", "checkpoint_abc"),
        uid: "uid-recreated",
      });
      expect(deleteRunner).toHaveBeenCalledWith(
        expect.objectContaining({
          name: getRestoreRunnerId("run_abc123", "checkpoint_abc"),
          body: { preconditions: { uid: "uid-existing" } },
        })
      );
      expect(createRunner).toHaveBeenCalledTimes(2);
    }
  );

  // Another delivery settled it first: deleted it, or replaced it.
  it.each([404, 409])("creates again when deleting the ended resume gets a %s", async (code) => {
    createRunner
      .mockRejectedValueOnce({ code: 409 })
      .mockResolvedValueOnce({ metadata: { uid: "uid-recreated" } });
    getRunner.mockResolvedValue(existing("Failed"));
    deleteRunner.mockRejectedValue({ code });

    await expect(manager().restore(keyedOptions(), checkpoint)).resolves.toMatchObject({
      uid: "uid-recreated",
    });
  });

  it("fails when deleting the ended resume fails otherwise", async () => {
    createRunner.mockRejectedValue({ code: 409 });
    getRunner.mockResolvedValue(existing("Failed"));
    deleteRunner.mockRejectedValue({ code: 500 });

    await expect(manager().restore(keyedOptions(), checkpoint)).rejects.toEqual({ code: 500 });
    expect(createRunner).toHaveBeenCalledTimes(1);
  });

  it("replaces an ended resume only once per delivery", async () => {
    createRunner.mockRejectedValue({ code: 409 });
    getRunner.mockResolvedValue(existing("Failed"));

    await expect(manager().restore(keyedOptions(), checkpoint)).rejects.toThrow(
      "already ended (Failed)"
    );
    expect(deleteRunner).toHaveBeenCalledTimes(1);
  });

  // The collector may not have taken the deleted resume's Secret yet.
  it("gives each resume create its own token Secret", async () => {
    createSecret.mockResolvedValue({ metadata: { uid: "uid-secret" } });
    const opts = keyedOptions({ deploymentToken: "token-abc" });

    await manager().restore(opts, checkpoint);
    await manager().restore(opts, checkpoint);

    const [first, second] = createSecret.mock.calls.map(([req]) => req.body.metadata.name);
    expect(first).not.toEqual(second);
    expect(first).toMatch(/-token-[0-9a-f]{8}$/);
    expect(createRunner.mock.calls[0]![0].body.spec.deployment.token.name).toBe(first);
  });

  it("keeps one token Secret name per cold start, so a redrive finds it", async () => {
    createSecret.mockResolvedValue({ metadata: { uid: "uid-secret" } });
    const opts = keyedOptions({ deploymentToken: "token-abc" });

    await manager().create(opts);
    await manager().create(opts);

    const [first, second] = createSecret.mock.calls.map(([req]) => req.body.metadata.name);
    expect(first).toEqual(second);
  });

  it("fails when the Runner in the way restores a different snapshot", async () => {
    createRunner.mockRejectedValue({ code: 409 });
    getRunner.mockResolvedValue(
      existing("Restoring", { snapshotID: "other-snap", node: "node-a" })
    );

    await expect(manager().restore(keyedOptions(), checkpoint)).rejects.toThrow(
      "not node-a/6f1c2a9e-snap"
    );
  });

  // The operator may have placed it on another node, from the regional store.
  it("leaves a resume of the same snapshot whatever node it names or landed on", async () => {
    createRunner.mockRejectedValue({ code: 409 });
    getRunner.mockResolvedValue({
      ...existing("Restoring", { snapshotID: "6f1c2a9e-snap", node: "node-b" }),
      status: { phase: "Restoring", placement: { node: "node-c" } },
    });

    await expect(manager().restore(keyedOptions(), checkpoint)).resolves.toEqual({
      runnerId: getRestoreRunnerId("run_abc123", "checkpoint_abc"),
      uid: "uid-existing",
    });
    expect(deleteRunner).not.toHaveBeenCalled();
  });

  it("fails when the Runner in the way cannot be read", async () => {
    createRunner.mockRejectedValue({ code: 409 });
    getRunner.mockRejectedValue({ code: 500 });

    await expect(manager().restore(keyedOptions(), checkpoint)).rejects.toEqual({ code: 500 });
  });

  // A requeue deletes the failed resume, and its redelivery can land in between.
  it("creates again when the Runner in the way is gone by the time it is read", async () => {
    createRunner
      .mockRejectedValueOnce({ code: 409 })
      .mockResolvedValueOnce({ metadata: { uid: "uid-recreated" } });
    getRunner.mockRejectedValue({ code: 404 });

    await expect(manager().restore(keyedOptions(), checkpoint)).resolves.toEqual({
      runnerId: getRestoreRunnerId("run_abc123", "checkpoint_abc"),
      uid: "uid-recreated",
    });
    expect(createRunner).toHaveBeenCalledTimes(2);
  });

  it("leaves a resume recreated by another delivery in between", async () => {
    createRunner.mockRejectedValue({ code: 409 });
    getRunner.mockRejectedValueOnce({ code: 404 }).mockResolvedValueOnce(existing("Pending"));

    await expect(manager().restore(keyedOptions(), checkpoint)).resolves.toEqual({
      runnerId: getRestoreRunnerId("run_abc123", "checkpoint_abc"),
      uid: "uid-existing",
    });
    expect(createRunner).toHaveBeenCalledTimes(2);
  });

  it("deletes a failed resume only while it is the Runner the watch saw", async () => {
    deleteRunner.mockReset();
    deleteRunner.mockResolvedValue({});

    await manager().deleteRestoreRunner("runner-abc123", "uid-seen");

    expect(deleteRunner).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "runner-abc123",
        namespace: "v4-runs",
        body: { preconditions: { uid: "uid-seen" } },
      })
    );
  });

  it("takes a resume already gone as deleted", async () => {
    deleteRunner.mockReset();
    deleteRunner.mockRejectedValue({ code: 404 });

    await expect(manager().deleteRestoreRunner("runner-abc123", "uid-seen")).resolves.toBe(
      undefined
    );
  });

  // 409 is the uid precondition refusing: the Runner under the name replaced ours.
  it.each([409, 500])("fails the delete on a %s", async (code) => {
    deleteRunner.mockReset();
    deleteRunner.mockRejectedValue({ code });

    await expect(manager().deleteRestoreRunner("runner-abc123", "uid-seen")).rejects.toEqual({
      code,
    });
  });

  it.each([
    ["microvm", "COMPUTE", true],
    ["microvm", "KUBERNETES", false],
    ["microvm", "DOCKER", false],
    ["container", "COMPUTE", false],
  ] as const)("on %s restores a %s checkpoint: %s", (runtime, type, expected) => {
    expect(manager(runtime).restores({ type })).toBe(expected);
  });
});

describe("RunCrdWorkloadManager.awaitRestore after the watch times out", () => {
  const timedOut = {
    ok: false as const,
    reason: "Timeout",
    error: "the Runner did not start within 10ms",
    uid: "uid-a",
  };

  function manager(result: unknown = timedOut) {
    const awaitRestore = vi.fn(async () => result);
    const m = new RunCrdWorkloadManager({
      workloadApiProtocol: "http",
      workloadApiPort: 8020,
      namespace: "v4-runs",
      nodeName: "node-a",
      runtime: "microvm",
      restoreInformer: { awaitRestore } as unknown as RunnerRestoreInformer,
    });
    return { m, awaitRestore };
  }

  function runnerAt(phase: string, uid = "uid-a", extra: Record<string, unknown> = {}) {
    return {
      metadata: { name: "runner-a", uid, creationTimestamp: "2026-10-01T10:00:00Z" },
      status: { phase, ...extra },
    };
  }

  beforeEach(() => {
    getRunner.mockReset();
  });

  it.each(["Running", "Suspending", "Succeeded"])(
    "counts a Runner read %s as started",
    async (phase) => {
      getRunner.mockResolvedValue(runnerAt(phase));

      await expect(
        manager().m.awaitRestore({ runnerId: "runner-a", uid: "uid-a" })
      ).resolves.toEqual({ ok: true, createdAt: new Date("2026-10-01T10:00:00Z"), uid: "uid-a" });
    }
  );

  it("settles a Runner read Failed with the operator's reason", async () => {
    getRunner.mockResolvedValue(
      runnerAt("Failed", "uid-a", {
        conditions: [{ type: "Failed", reason: "PodStartTimeout", message: "no pod in 15m" }],
      })
    );

    await expect(
      manager().m.awaitRestore({ runnerId: "runner-a", uid: "uid-a" })
    ).resolves.toMatchObject({ ok: false, reason: "PodStartTimeout", uid: "uid-a" });
  });

  it("stays a timeout while the Runner is still starting", async () => {
    getRunner.mockResolvedValue(runnerAt("Restoring"));

    await expect(manager().m.awaitRestore({ runnerId: "runner-a", uid: "uid-a" })).resolves.toEqual(
      timedOut
    );
  });

  it("stays a timeout when another Runner has the name", async () => {
    getRunner.mockResolvedValue(runnerAt("Running", "uid-b"));

    await expect(manager().m.awaitRestore({ runnerId: "runner-a", uid: "uid-a" })).resolves.toEqual(
      timedOut
    );
  });

  it.each([404, 500])("stays a timeout when the read gets a %s", async (code) => {
    getRunner.mockRejectedValue({ code });

    await expect(manager().m.awaitRestore({ runnerId: "runner-a", uid: "uid-a" })).resolves.toEqual(
      timedOut
    );
  });

  it("reads nothing for a watch that was aborted or ended on its own", async () => {
    const abort = new AbortController();
    abort.abort();

    await manager().m.awaitRestore({ runnerId: "runner-a", uid: "uid-a" }, undefined, abort.signal);
    await manager({ ok: true }).m.awaitRestore({ runnerId: "runner-a", uid: "uid-a" });

    expect(getRunner).not.toHaveBeenCalled();
  });
});

describe("restoreOutcome", () => {
  it.each([undefined, "Pending", "Admitted", "Scheduling", "Restoring"])(
    "is still waiting while the Runner is %s",
    (phase) => {
      expect(restoreOutcome({ status: phase ? { phase } : undefined })).toBeUndefined();
    }
  );

  it.each(["Running", "Suspending", "Succeeded"])("is a success once the Runner is %s", (phase) => {
    expect(restoreOutcome({ status: { phase } })).toEqual({ ok: true });
  });

  it("is a failure carrying the operator's reason", () => {
    const runner = {
      status: {
        phase: "Failed",
        conditions: [
          {
            type: "Failed",
            status: "True",
            reason: "StartError",
            message: "pulling the image: 401",
          },
        ],
      },
    };
    expect(restoreOutcome(runner)).toEqual({
      ok: false,
      reason: "StartError",
      error: "StartError: pulling the image: 401",
      message: "pulling the image: 401",
    });
  });

  it("is a failure even when the operator recorded no reason", () => {
    expect(restoreOutcome({ status: { phase: "Failed" } })).toEqual({
      ok: false,
      reason: "Unknown",
      error: "the Runner failed with no reason recorded",
    });
  });
});

describe("awaitRestoreOf", () => {
  /** Answers each read with the next response, repeating the last. `{ throw: err }` fails that read. */
  function reads(...responses: unknown[]) {
    const log: unknown[] = [];
    let i = 0;
    const readRunner = async () => {
      const response = responses[Math.min(i++, responses.length - 1)];
      log.push(response);
      if (response && typeof response === "object" && "throw" in response) {
        throw response.throw;
      }
      return response;
    };
    return { readRunner, log };
  }

  function awaitWith(readRunner: () => Promise<unknown>, timeoutMs = 1_000) {
    return awaitRestoreOf(readRunner, { pollMs: 1, timeoutMs, onReadError: () => {} });
  }

  it("waits through Restoring until the Runner is Running", async () => {
    const { readRunner, log } = reads(
      { status: { phase: "Pending" } },
      { status: { phase: "Restoring" } },
      { status: { phase: "Running" } }
    );

    await expect(awaitWith(readRunner)).resolves.toEqual({ ok: true });
    expect(log).toHaveLength(3);
  });

  it("reports a failed restore with the operator's reason", async () => {
    const { readRunner } = reads(
      { status: { phase: "Restoring" } },
      {
        status: {
          phase: "Failed",
          conditions: [{ type: "Failed", reason: "SnapshotNodeGone", message: "node a is gone" }],
        },
      }
    );

    await expect(awaitWith(readRunner)).resolves.toEqual({
      ok: false,
      reason: "SnapshotNodeGone",
      error: "SnapshotNodeGone: node a is gone",
      message: "node a is gone",
    });
  });

  it("waits past a Runner by the same name that is not the one it created", async () => {
    const failed = {
      metadata: { uid: "uid-old" },
      status: { phase: "Failed", conditions: [{ type: "Failed", reason: "StartError" }] },
    };
    const { readRunner, log } = reads(failed, {
      metadata: { uid: "uid-new" },
      status: { phase: "Running" },
    });

    await expect(
      awaitRestoreOf(readRunner, {
        uid: "uid-new",
        pollMs: 1,
        timeoutMs: 1_000,
        onReadError: () => {},
      })
    ).resolves.toEqual({ ok: true, uid: "uid-new" });
    expect(log).toHaveLength(2);
  });

  it("names the Runner it waited on when it times out", async () => {
    const { readRunner } = reads({ metadata: { uid: "uid-a" }, status: { phase: "Restoring" } });

    await expect(
      awaitRestoreOf(readRunner, { uid: "uid-a", pollMs: 1, timeoutMs: 20, onReadError: () => {} })
    ).resolves.toMatchObject({ ok: false, reason: "Timeout", uid: "uid-a" });
  });

  it("keeps polling through a read that may succeed next time", async () => {
    const readErrors: unknown[] = [];
    const { readRunner } = reads({ throw: { code: 500 } }, { status: { phase: "Running" } });

    await expect(
      awaitRestoreOf(readRunner, {
        pollMs: 1,
        timeoutMs: 1_000,
        onReadError: (err) => readErrors.push(err),
      })
    ).resolves.toEqual({ ok: true });
    expect(readErrors).toEqual([{ code: 500 }]);
  });

  it("fails when the Runner is gone", async () => {
    const { readRunner } = reads({ throw: { code: 404 } });

    await expect(awaitWith(readRunner)).resolves.toEqual({
      ok: false,
      reason: "RunnerGone",
      error: "the Runner no longer exists",
    });
  });

  it("stops polling once aborted", async () => {
    const abort = new AbortController();
    const read = vi.fn(async () => ({
      metadata: { uid: "uid-a" },
      status: { phase: "Restoring" },
    }));
    const outcome = awaitRestoreOf(read, {
      uid: "uid-a",
      pollMs: 60_000,
      timeoutMs: 600_000,
      signal: abort.signal,
      onReadError: () => {},
    });

    abort.abort();

    await expect(outcome).resolves.toMatchObject({ ok: false, reason: "Timeout" });
    expect(read).not.toHaveBeenCalled();
  });

  it("gives up after its timeout", async () => {
    const { readRunner } = reads({ status: { phase: "Restoring" } });

    await expect(awaitWith(readRunner, 20)).resolves.toEqual({
      ok: false,
      reason: "Timeout",
      error: "the Runner did not start within 20ms",
    });
  });

  it("reports each phase it reads and when the Runner was created", async () => {
    const phases: unknown[] = [];
    const { readRunner } = reads(
      { status: { phase: "Scheduling" } },
      {
        metadata: { creationTimestamp: "2026-10-01T10:00:00Z" },
        status: { phase: "Running" },
      }
    );

    await expect(
      awaitRestoreOf(readRunner, {
        pollMs: 1,
        timeoutMs: 1_000,
        onPhase: (phase) => phases.push(phase),
        onReadError: () => {},
      })
    ).resolves.toEqual({ ok: true, createdAt: new Date("2026-10-01T10:00:00Z") });
    expect(phases).toEqual(["Scheduling", "Running"]);
  });

  it("doubles the wait after each 429 or 5xx in a row", async () => {
    const at: number[] = [];
    const responses = [{ code: 429 }, { code: 503 }];
    const readRunner = async () => {
      at.push(Date.now());
      const err = responses.shift();
      if (err) {
        throw err;
      }
      return { status: { phase: "Running" } };
    };

    await expect(
      awaitRestoreOf(readRunner, { pollMs: 20, timeoutMs: 5_000, onReadError: () => {} })
    ).resolves.toEqual({ ok: true });
    // Timers can fire a millisecond early, never late enough to matter here.
    expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(39);
    expect(at[2]! - at[1]!).toBeGreaterThanOrEqual(79);
  });
});

describe("pollDelayMs", () => {
  const far = () => Date.now() + 10 * 60_000;

  it("is the poll interval until the API server sheds or fails a read", () => {
    expect(pollDelayMs(5_000, 0, far())).toBe(5_000);
  });

  it("doubles per overloaded read and stops at a minute", () => {
    expect(pollDelayMs(5_000, 1, far())).toBe(10_000);
    expect(pollDelayMs(5_000, 3, far())).toBe(40_000);
    expect(pollDelayMs(5_000, 10, far())).toBe(60_000);
  });

  it("never waits past the deadline", () => {
    const delay = pollDelayMs(5_000, 3, Date.now() + 1_000);
    expect(delay).toBeLessThanOrEqual(1_000);
    expect(pollDelayMs(5_000, 0, Date.now() - 1)).toBe(0);
  });
});

describe("RunnerRestoreInformer", () => {
  function fakeInformer() {
    const handlers: Record<string, Array<(obj: unknown) => void>> = {};
    const cache = new Map<string, unknown>();
    return {
      cache,
      on: (verb: string, fn: (obj: unknown) => void) => (handlers[verb] ??= []).push(fn),
      off: () => {},
      start: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      get: (name: string) => cache.get(name),
      list: () => [...cache.values()],
      emit: (verb: string, obj: unknown) => handlers[verb]?.forEach((fn) => fn(obj)),
    };
  }

  function setup() {
    const informer = fakeInformer();
    const makeInformer = vi.fn(() => informer);
    const unwatched: unknown[] = [];
    const adopted: unknown[] = [];
    const restoreInformer = new RunnerRestoreInformer({
      namespace: "v4-runs",
      k8s: {
        makeInformer,
        custom: { listNamespacedCustomObject: listRunners },
      } as unknown as K8sApi,
      onUnwatchedFailure: (failure) => unwatched.push(failure),
      onUnwatchedRestore: (restore) => adopted.push(restore),
    });
    const list = (makeInformer.mock.calls[0] as unknown as [string, () => Promise<unknown>])[1];
    return { informer, makeInformer, restoreInformer, unwatched, adopted, list };
  }

  type WatchCall = {
    path: string;
    query: Record<string, string>;
    callback: (phase: string, obj: unknown) => void;
    done: (err: unknown) => void;
  };

  /** The client's own ListWatch over a fake Watch, which can fail to connect as the real one does. */
  function listWatchSetup(connects: Array<"ok" | "fail"> = []) {
    const calls: WatchCall[] = [];
    const watch = {
      watch: vi.fn(
        async (
          path: string,
          query: Record<string, string>,
          callback: WatchCall["callback"],
          done: WatchCall["done"]
        ) => {
          calls.push({ path, query, callback, done });
          // The real Watch calls done with its fetch error before returning.
          if (connects.shift() === "fail") {
            done(new Error("connect ECONNREFUSED"));
          }
          return { abort: () => {} };
        }
      ),
    };
    const restoreInformer = new RunnerRestoreInformer({
      namespace: "v4-runs",
      reconnectIntervalMs: 1,
      k8s: {
        makeInformer: (path: string, listFn: ListPromise<KubernetesObject>, selector?: string) =>
          new ListWatch(path, watch as unknown as Watch, listFn, false, selector),
        custom: { listNamespacedCustomObject: listRunners },
      } as unknown as K8sApi,
    });
    return { calls, restoreInformer };
  }

  function runner(
    name: string,
    phase?: string,
    extra: Record<string, unknown> = {},
    uid = `uid-${name}`
  ) {
    return {
      metadata: { name, namespace: "v4-runs", uid, creationTimestamp: "2026-10-01T10:00:00Z" },
      status: phase ? { phase, ...extra } : undefined,
    };
  }

  const failed = (name: string) =>
    runner(name, "Failed", {
      conditions: [{ type: "Failed", reason: "SnapshotNodeGone", message: "node a is gone" }],
    });

  it("watches only labelled restore Runners", async () => {
    const { makeInformer } = setup();

    expect(makeInformer).toHaveBeenCalledWith(
      "/apis/compute.trigger.dev/v1alpha1/namespaces/v4-runs/runners?timeoutSeconds=300",
      expect.any(Function),
      `${RESTORE_LABEL}=true`
    );
    listRunners.mockReset();
    listRunners.mockResolvedValue({ items: [], metadata: {} });
    await (makeInformer.mock.calls[0] as unknown as [string, () => Promise<unknown>])[1]();
    expect(listRunners).toHaveBeenCalledWith(
      expect.objectContaining({ labelSelector: `${RESTORE_LABEL}=true` })
    );
  });

  it("resolves when the Runner's phase moves to Running, ignoring other Runners", async () => {
    const { informer, restoreInformer } = setup();
    const phases: unknown[] = [];
    let settled = false;
    const outcome = restoreInformer
      .awaitRestore("runner-a", { timeoutMs: 60_000, onPhase: (phase) => phases.push(phase) })
      .finally(() => (settled = true));

    informer.emit("add", runner("runner-a", "Pending"));
    informer.emit("update", runner("runner-b", "Running"));
    informer.emit("update", runner("runner-a", "Restoring"));
    await Promise.resolve();
    expect(settled).toBe(false);
    informer.emit("update", runner("runner-a", "Running"));

    await expect(outcome).resolves.toEqual({
      ok: true,
      createdAt: new Date("2026-10-01T10:00:00Z"),
      uid: "uid-runner-a",
    });
    expect(phases).toEqual(["Pending", "Restoring", "Running"]);
  });

  it("resolves a failure with the operator's reason", async () => {
    const { informer, restoreInformer } = setup();
    const outcome = restoreInformer.awaitRestore("runner-a", { timeoutMs: 60_000 });

    informer.emit("update", failed("runner-a"));

    await expect(outcome).resolves.toMatchObject({ ok: false, reason: "SnapshotNodeGone" });
  });

  it("resolves when the Runner is deleted before it starts", async () => {
    const { informer, restoreInformer } = setup();
    const outcome = restoreInformer.awaitRestore("runner-a", { timeoutMs: 60_000 });

    informer.emit("delete", runner("runner-a", "Restoring"));

    await expect(outcome).resolves.toEqual({
      ok: false,
      reason: "RunnerGone",
      error: "the Runner no longer exists",
    });
  });

  it("resolves from the cache when the Runner's events came before the waiter", async () => {
    const { informer, restoreInformer } = setup();
    informer.cache.set("runner-a", failed("runner-a"));

    await expect(
      restoreInformer.awaitRestore("runner-a", { timeoutMs: 60_000 })
    ).resolves.toMatchObject({ ok: false, reason: "SnapshotNodeGone" });
  });

  it("ignores a cached or replaced Runner by the same name that it did not create", async () => {
    const { informer, restoreInformer } = setup();
    informer.cache.set("runner-a", runner("runner-a", "Failed", {}, "uid-old"));
    let settled = false;
    const outcome = restoreInformer
      .awaitRestore("runner-a", { uid: "uid-new", timeoutMs: 60_000 })
      .finally(() => (settled = true));

    informer.emit("update", runner("runner-a", "Failed", {}, "uid-old"));
    informer.emit("delete", runner("runner-a", "Failed", {}, "uid-old"));
    await Promise.resolve();
    expect(settled).toBe(false);
    informer.emit("add", runner("runner-a", "Running", {}, "uid-new"));

    await expect(outcome).resolves.toMatchObject({ ok: true, uid: "uid-new" });
  });

  it("gives up after its timeout", async () => {
    const { restoreInformer } = setup();

    await expect(restoreInformer.awaitRestore("runner-a", { timeoutMs: 10 })).resolves.toEqual({
      ok: false,
      reason: "Timeout",
      error: "the Runner did not start within 10ms",
    });
  });

  it("shares one wait between callers for the same Runner", async () => {
    const { informer, restoreInformer } = setup();
    const first = restoreInformer.awaitRestore("runner-a", { timeoutMs: 60_000 });
    const second = restoreInformer.awaitRestore("runner-a", { timeoutMs: 60_000 });

    informer.emit("update", runner("runner-a", "Running"));

    expect(second).toBe(first);
    await expect(first).resolves.toMatchObject({ ok: true });
  });

  it("surfaces a restore listed already failed with nothing waiting on it", () => {
    const { informer, unwatched } = setup();
    const bootstrap = { runFriendlyID: "run_abc", snapshotFriendlyID: "snapshot_abc" };

    informer.emit("add", runner("runner-live", "Running"));
    informer.emit("update", failed("runner-updated"));
    informer.emit("add", { ...failed("runner-a"), spec: { bootstrap } });

    expect(unwatched).toEqual([
      {
        runnerId: "runner-a",
        runFriendlyId: "run_abc",
        snapshotFriendlyId: "snapshot_abc",
        outcome: expect.objectContaining({
          ok: false,
          reason: "SnapshotNodeGone",
          uid: "uid-runner-a",
        }),
      },
    ]);
  });

  it("carries the Runner's owner environment on a restore it did not watch", async () => {
    const { informer, unwatched, adopted, list } = setup();
    const bootstrap = { runFriendlyID: "run_abc", snapshotFriendlyID: "snapshot_abc" };
    const owner = { envID: "env_abc" };
    const starting = { ...runner("runner-b", "Restoring"), spec: { bootstrap, owner } };
    listRunners.mockReset();
    listRunners.mockResolvedValue({ items: [starting], metadata: {} });

    await list();
    informer.emit("add", { ...failed("runner-a"), spec: { bootstrap, owner } });
    informer.emit("add", starting);

    expect(unwatched).toEqual([expect.objectContaining({ environmentId: "env_abc" })]);
    expect(adopted).toEqual([expect.objectContaining({ environmentId: "env_abc" })]);
  });

  it("gets a restore listed already failed reported against its bootstrap snapshot", async () => {
    const informer = fakeInformer();
    const report = vi.fn(async () => ({ success: true as const }));
    const deleted: unknown[] = [];
    const settled: Promise<unknown>[] = [];
    new RunnerRestoreInformer({
      namespace: "v4-runs",
      k8s: {
        makeInformer: () => informer,
        custom: { listNamespacedCustomObject: listRunners },
      } as unknown as K8sApi,
      onUnwatchedFailure: ({ runnerId, outcome }) =>
        void settled.push(
          settleRestoreFailure(
            { runnerId, outcome },
            { deleteRunner: async (...args) => void deleted.push(args), report }
          )
        ),
    });
    const bootstrap = { runFriendlyID: "run_abc", snapshotFriendlyID: "snapshot_abc" };

    informer.emit("add", {
      ...runner("runner-a", "Failed", {
        conditions: [{ type: "Failed", reason: "PodStartTimeout", message: "no pod in 15m" }],
      }),
      spec: { bootstrap },
    });
    await Promise.all(settled);

    expect(deleted).toEqual([["runner-a", "uid-runner-a"]]);
    expect(report).toHaveBeenCalledWith({
      outcome: "requeue",
      reason: "PodStartTimeout",
      message: "no pod in 15m",
    });
  });

  it("watches a restore the first list found still starting, once", async () => {
    const { informer, adopted, list } = setup();
    const bootstrap = { runFriendlyID: "run_abc", snapshotFriendlyID: "snapshot_abc" };
    const listed = { ...runner("runner-a", "Restoring"), spec: { bootstrap } };
    listRunners.mockReset();
    listRunners.mockResolvedValue({ items: [listed], metadata: {} });

    await list();
    informer.emit("add", listed);
    informer.emit("add", listed);
    // Created after the first list, so whoever created it watches it.
    informer.emit("add", runner("runner-b", "Pending"));
    await list();
    informer.emit("add", { ...runner("runner-c", "Restoring"), spec: { bootstrap } });

    expect(adopted).toEqual([
      {
        runnerId: "runner-a",
        uid: "uid-runner-a",
        runFriendlyId: "run_abc",
        snapshotFriendlyId: "snapshot_abc",
      },
    ]);
  });

  it("does not take over a listed restore something here already waits on", async () => {
    const { informer, restoreInformer, adopted, list } = setup();
    listRunners.mockReset();
    listRunners.mockResolvedValue({ items: [runner("runner-a", "Restoring")], metadata: {} });
    void restoreInformer.awaitRestore("runner-a", { timeoutMs: 60_000 });

    await list();
    informer.emit("add", runner("runner-a", "Restoring"));

    expect(adopted).toEqual([]);
  });

  it("keeps a separate wait for each Runner by the same name", async () => {
    const { informer, restoreInformer } = setup();
    let oldSettled = false;
    void restoreInformer
      .awaitRestore("runner-a", { uid: "uid-old", timeoutMs: 60_000 })
      .finally(() => (oldSettled = true));
    const fresh = restoreInformer.awaitRestore("runner-a", { uid: "uid-new", timeoutMs: 60_000 });

    informer.emit("add", runner("runner-a", "Running", {}, "uid-new"));

    await expect(fresh).resolves.toMatchObject({ ok: true, uid: "uid-new" });
    expect(oldSettled).toBe(false);
  });

  it("ends an aborted wait as a timeout, leaving others", async () => {
    const { informer, restoreInformer } = setup();
    const abort = new AbortController();
    const aborted = restoreInformer.awaitRestore("runner-a", {
      uid: "uid-old",
      timeoutMs: 60_000,
      signal: abort.signal,
    });
    const other = restoreInformer.awaitRestore("runner-a", { uid: "uid-new", timeoutMs: 60_000 });

    abort.abort();
    informer.emit("update", runner("runner-a", "Running", {}, "uid-new"));

    await expect(aborted).resolves.toMatchObject({ ok: false, reason: "Timeout" });
    await expect(other).resolves.toMatchObject({ ok: true });
  });

  it("keeps reconnecting while the watch fails to connect", async () => {
    listRunners.mockReset();
    listRunners.mockResolvedValue({ items: [], metadata: { resourceVersion: "1" } });
    const { calls, restoreInformer } = listWatchSetup(["ok", "fail", "fail", "ok"]);
    await restoreInformer.start();
    const outcome = restoreInformer.awaitRestore("runner-a", { timeoutMs: 60_000 });

    calls[0]!.done(new Error("stream reset"));
    await vi.waitFor(() => expect(calls).toHaveLength(4));
    calls[3]!.callback("ADDED", runner("runner-a", "Running"));

    await expect(outcome).resolves.toMatchObject({ ok: true });
    await restoreInformer.stop();
  });

  it("reconnects after a failed relist without dropping its cached Runners", async () => {
    listRunners.mockReset();
    listRunners
      .mockResolvedValueOnce({
        items: [runner("runner-a", "Restoring")],
        metadata: { resourceVersion: "1" },
      })
      .mockRejectedValueOnce({ code: 503 })
      .mockResolvedValue({
        items: [runner("runner-a", "Restoring")],
        metadata: { resourceVersion: "9" },
      });
    const { calls, restoreInformer } = listWatchSetup();
    await restoreInformer.start();
    const outcome = restoreInformer.awaitRestore("runner-a", { timeoutMs: 60_000 });

    // A 410 in the stream, then the close: the client relists on its own.
    calls[0]!.callback("ERROR", { code: 410 });
    calls[0]!.done(null);
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    calls[1]!.callback("MODIFIED", {
      ...runner("runner-a", "Running"),
      metadata: { ...runner("runner-a").metadata, resourceVersion: "10" },
    });

    await expect(outcome).resolves.toMatchObject({ ok: true });
    expect(listRunners).toHaveBeenCalledTimes(3);
    expect(calls[1]!.query.resourceVersion).toBe("9");
    await restoreInformer.stop();
  });

  // Otherwise a reconnect replays every event since the list.
  it("resumes the watch from the last event it saw", async () => {
    listRunners.mockReset();
    listRunners.mockResolvedValue({ items: [], metadata: { resourceVersion: "1" } });
    const { calls, restoreInformer } = listWatchSetup();
    await restoreInformer.start();

    calls[0]!.callback("ADDED", {
      ...runner("runner-a", "Pending"),
      metadata: { ...runner("runner-a").metadata, resourceVersion: "5" },
    });
    calls[0]!.callback("BOOKMARK", { metadata: { resourceVersion: "7" } });
    calls[0]!.done(null);
    await vi.waitFor(() => expect(calls).toHaveLength(2));

    expect(calls[1]!.query.resourceVersion).toBe("7");
    await restoreInformer.stop();
  });

  // A connection that died without closing raises nothing, so restores would go unseen.
  it("reconnects a watch that goes silent past its timeout, from the last event", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    try {
      listRunners.mockReset();
      listRunners.mockResolvedValue({ items: [], metadata: { resourceVersion: "1" } });
      const { calls, restoreInformer } = listWatchSetup();
      await restoreInformer.start();
      calls[0]!.callback("BOOKMARK", { metadata: { resourceVersion: "7" } });

      await vi.advanceTimersByTimeAsync(300_000);
      expect(calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(calls).toHaveLength(2));

      expect(calls[1]!.path).toBe(
        "/apis/compute.trigger.dev/v1alpha1/namespaces/v4-runs/runners?timeoutSeconds=300"
      );
      expect(calls[1]!.query.resourceVersion).toBe("7");
      await restoreInformer.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("coldStartState", () => {
  function coldStart(phase?: string, snapshotFriendlyID = "snapshot_1") {
    return { spec: { bootstrap: { snapshotFriendlyID } }, status: phase ? { phase } : {} };
  }

  it.each([
    [undefined, "starting"],
    ["Pending", "starting"],
    ["Scheduling", "starting"],
    ["Running", "started"],
    ["Suspending", "started"],
    ["Succeeded", "started"],
    ["Failed", "failed"],
  ])("a Runner in phase %s is %s", (phase, expected) => {
    // Catches: a started or failed Runner read as still starting, so its run stays heartbeated.
    expect(coldStartState(coldStart(phase), "snapshot_1")).toBe(expected);
  });

  it("is superseded once a later delivery's Runner took the name", () => {
    // Catches: a later delivery's Runner heartbeated under an earlier delivery's snapshot.
    expect(coldStartState(coldStart("Pending", "snapshot_2"), "snapshot_1")).toBe("superseded");
  });
});

describe("startingColdStart", () => {
  function runner(opts: { phase?: string; restore?: boolean } = {}) {
    return {
      metadata: {
        name: "runner-a",
        creationTimestamp: "2026-11-09T10:00:00Z",
        ...(opts.restore ? { labels: { [RESTORE_LABEL]: "true" } } : {}),
      },
      spec: { bootstrap: { runFriendlyID: "run_a", snapshotFriendlyID: "snapshot_1" } },
      status: opts.phase ? { phase: opts.phase } : {},
    };
  }

  it("takes the heartbeat's run, snapshot, runner and creation time from a starting Runner", () => {
    // Catches: an adopted cold start heartbeated under the wrong ids or limit.
    expect(startingColdStart(runner({ phase: "Pending" }))).toEqual({
      runFriendlyId: "run_a",
      snapshotFriendlyId: "snapshot_1",
      runnerId: "runner-a",
      createdAt: new Date("2026-11-09T10:00:00Z"),
    });
  });

  it.each([
    ["a resume", { restore: true }],
    ["a running Runner", { phase: "Running" }],
    ["a failed Runner", { phase: "Failed" }],
  ])("leaves out %s", (_name, opts) => {
    // Catches: adoption heartbeating a resume the restore watch owns, or a Runner past its start.
    expect(startingColdStart(runner(opts))).toBeUndefined();
  });
});

describe("classifyRestoreFailure", () => {
  it.each([
    ["SnapshotNodeGone", { outcome: "fail" }],
    ["SnapshotNodeUnschedulable", { outcome: "fail" }],
    // The node may take the resume once its memory pressure clears, so the checkpoint is kept.
    ["SnapshotNodeMemoryPressureTimeout", { outcome: "requeue", deleteRunner: true }],
    ["RestoreNotSupported", { outcome: "fail" }],
    ["SnapshotNotFound", { outcome: "fail" }],
    // The node runtime will not restore this snapshot for this Runner on any attempt.
    ["SnapshotRefused", { outcome: "fail" }],
    // An encrypted snapshot that failed its integrity check fails the same way on any node.
    ["SnapshotIntegrity", { outcome: "fail" }],
    // The template may be on another node, so a resume is requeued rather than failed.
    ["TemplateNotFound", { outcome: "requeue", deleteRunner: true }],
    ["PodStartTimeout", { outcome: "requeue", deleteRunner: true }],
    ["StartError", { outcome: "requeue", deleteRunner: true }],
    ["ContainerFailed", { outcome: "requeue", deleteRunner: true }],
    ["PodFailed", { outcome: "requeue", deleteRunner: true }],
    ["Unknown", { outcome: "requeue", deleteRunner: true }],
    ["SomethingNew", { outcome: "requeue", deleteRunner: true }],
    ["Timeout", undefined],
    ["RunnerGone", { outcome: "requeue", deleteRunner: false }],
    ["ReadFailed", undefined],
  ])("%s -> %j", (reason, expected) => {
    expect(classifyRestoreFailure(reason)).toEqual(expected);
  });
});

describe("settleRestoreFailure", () => {
  function failure(reason: string, uid: string | null = "uid-a", message?: string) {
    return {
      runnerId: "runner-a",
      outcome: {
        ok: false as const,
        reason,
        error: `${reason}: ${message ?? "detail"}`,
        ...(message ? { message } : {}),
        uid: uid ?? undefined,
      },
    };
  }

  function deps(
    opts: {
      deleteError?: unknown;
      report?: { success: true } | { success: false; error: string; statusCode?: number };
    } = {}
  ) {
    const calls: string[] = [];
    const deleteRunner = vi.fn(async (_runnerId: string, _uid: string) => {
      calls.push("delete");
      if (opts.deleteError) {
        throw opts.deleteError;
      }
    });
    const report = vi.fn(async (_body: unknown) => {
      calls.push("report");
      return opts.report ?? { success: true as const };
    });
    return { calls, deleteRunner, report };
  }

  it("deletes the Runner it saw, then requeues", async () => {
    const d = deps();

    await expect(
      settleRestoreFailure(failure("StartError", "uid-a", "pulling the image: 401"), d)
    ).resolves.toEqual({ action: "reported", outcome: "requeue", result: "ok" });
    expect(d.calls).toEqual(["delete", "report"]);
    expect(d.deleteRunner).toHaveBeenCalledWith("runner-a", "uid-a");
    expect(d.report).toHaveBeenCalledWith({
      outcome: "requeue",
      reason: "StartError",
      message: "pulling the image: 401",
    });
  });

  it("deletes a resume whose template is missing, then requeues it", async () => {
    const d = deps();
    const message = "template abc is not available on node node-a: not in the store";

    await expect(
      settleRestoreFailure(failure("TemplateNotFound", "uid-a", message), d)
    ).resolves.toEqual({ action: "reported", outcome: "requeue", result: "ok" });
    expect(d.calls).toEqual(["delete", "report"]);
    expect(d.report).toHaveBeenCalledWith({
      outcome: "requeue",
      reason: "TemplateNotFound",
      message,
    });
  });

  // A cold start has no checkpoint tying it to this lane, so the platform moves it.
  it("deletes a cold start whose template is missing, then reports a fallback", async () => {
    const d = deps();
    const message = "template abc is not available on node node-a: not in the store";

    await expect(
      settleRestoreFailure(
        {
          ...failure("TemplateNotFound", "uid-a", message),
          action: { outcome: "fallback", deleteRunner: true },
        },
        d
      )
    ).resolves.toEqual({ action: "reported", outcome: "fallback", result: "ok" });
    expect(d.calls).toEqual(["delete", "report"]);
    expect(d.report).toHaveBeenCalledWith({
      outcome: "fallback",
      reason: "TemplateNotFound",
      message,
    });
  });

  it("reports no fallback for a cold start whose Runner was not deleted", async () => {
    const d = deps({ deleteError: new Error("connection reset") });

    await expect(
      settleRestoreFailure(
        { ...failure("TemplateNotFound"), action: { outcome: "fallback", deleteRunner: true } },
        d
      )
    ).resolves.toEqual({ action: "kept", error: "connection reset" });
    expect(d.report).not.toHaveBeenCalled();
  });

  // The Runner may be running a guest the watch never saw start.
  it("neither deletes nor reports a Runner the watch timed out on", async () => {
    const d = deps();

    await expect(settleRestoreFailure(failure("Timeout"), d)).resolves.toEqual({
      action: "none",
    });
    expect(d.calls).toEqual([]);
  });

  it("requeues a Runner already gone without deleting anything", async () => {
    const d = deps();

    await settleRestoreFailure(failure("RunnerGone", null), d);

    expect(d.calls).toEqual(["report"]);
  });

  it("does not requeue when the delete fails, since the redelivery would hit the held Runner", async () => {
    const d = deps({ deleteError: { code: 409, message: "uid precondition failed" } });

    await expect(settleRestoreFailure(failure("PodStartTimeout"), d)).resolves.toMatchObject({
      action: "kept",
    });
    expect(d.report).not.toHaveBeenCalled();
  });

  // A role without delete on runners leaves the run to the stall timeout, as before restores were reported.
  it("does not requeue when the delete is forbidden, and says so", async () => {
    const d = deps({
      deleteError: Object.assign(new Error("runners is forbidden"), { code: 403 }),
    });

    await expect(settleRestoreFailure(failure("PodStartTimeout"), d)).resolves.toEqual({
      action: "kept",
      error: "runners is forbidden",
      forbidden: true,
    });
    expect(d.report).not.toHaveBeenCalled();
  });

  it("does not requeue without a uid to guard the delete", async () => {
    const d = deps();

    await expect(settleRestoreFailure(failure("PodStartTimeout", null), d)).resolves.toMatchObject({
      action: "kept",
    });
    expect(d.calls).toEqual([]);
  });

  it("fails a restore that cannot go ahead with the operator's message, then deletes the Runner", async () => {
    const d = deps();

    await expect(
      settleRestoreFailure(failure("SnapshotNodeGone", "uid-a", "node a is gone"), d)
    ).resolves.toEqual({ action: "reported", outcome: "fail", result: "ok" });
    expect(d.calls).toEqual(["report", "delete"]);
    expect(d.deleteRunner).toHaveBeenCalledWith("runner-a", "uid-a");
    expect(d.report).toHaveBeenCalledWith({
      outcome: "fail",
      reason: "SnapshotNodeGone",
      message: "node a is gone",
    });
  });

  it("fails a resume whose snapshot the node runtime refused, then deletes the Runner", async () => {
    const d = deps();

    await expect(
      settleRestoreFailure(failure("SnapshotRefused", "uid-a", "snapshot owner does not match"), d)
    ).resolves.toEqual({ action: "reported", outcome: "fail", result: "ok" });
    expect(d.calls).toEqual(["report", "delete"]);
    expect(d.report).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "fail", reason: "SnapshotRefused" })
    );
  });

  it("reports nothing when the Runner could not be read", async () => {
    const d = deps();

    await expect(settleRestoreFailure(failure("ReadFailed"), d)).resolves.toEqual({
      action: "none",
    });
    expect(d.calls).toEqual([]);
  });

  it("takes a 409 as the run having moved on", async () => {
    const d = deps({ report: { success: false, error: "conflict", statusCode: 409 } });

    await expect(settleRestoreFailure(failure("SnapshotNodeGone"), d)).resolves.toEqual({
      action: "reported",
      outcome: "fail",
      result: "conflict",
      error: "conflict",
    });
    expect(d.report).toHaveBeenCalledTimes(1);
    expect(d.calls).toEqual(["report", "delete"]);
  });

  // Kept, so the next supervisor to list it tries the report again.
  it("keeps a failed Runner whose fail report did not land", async () => {
    const d = deps({ report: { success: false, error: "unavailable", statusCode: 503 } });

    await settleRestoreFailure(failure("SnapshotNotFound"), d);

    expect(d.calls).toEqual(["report"]);
  });

  it("returns a failed cleanup delete with the report it followed", async () => {
    const d = deps({ deleteError: { code: 500, message: "etcd timeout" } });

    await expect(settleRestoreFailure(failure("SnapshotNodeGone"), d)).resolves.toMatchObject({
      action: "reported",
      outcome: "fail",
      result: "ok",
      cleanupError: expect.any(String),
    });
  });

  it("returns any other report failure as an error", async () => {
    const d = deps({ report: { success: false, error: "unavailable", statusCode: 503 } });

    await expect(settleRestoreFailure(failure("StartError"), d)).resolves.toMatchObject({
      action: "reported",
      outcome: "requeue",
      result: "error",
    });
  });
});

describe("restoreHeartbeat", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    return () => vi.useRealTimers();
  });

  it("beats while the Runner is starting and stops once it runs", async () => {
    const beat = vi.fn(async () => {});
    const heartbeat = restoreHeartbeat(beat, 10);

    heartbeat.onPhase("Scheduling");
    await vi.advanceTimersByTimeAsync(20);
    expect(beat).toHaveBeenCalledTimes(2);

    // The same beat carries on through Restoring rather than starting over.
    await vi.advanceTimersByTimeAsync(5);
    heartbeat.onPhase("Restoring");
    await vi.advanceTimersByTimeAsync(5);
    expect(beat).toHaveBeenCalledTimes(3);

    heartbeat.onPhase("Running");
    await vi.advanceTimersByTimeAsync(100);
    expect(beat).toHaveBeenCalledTimes(3);
  });

  // Reads failing past the platform's stall timeout must not requeue a healthy restore.
  it("beats before any phase is read", async () => {
    const beat = vi.fn(async () => {});
    const heartbeat = restoreHeartbeat(beat, 10);

    await vi.advanceTimersByTimeAsync(25);
    expect(beat).toHaveBeenCalledTimes(2);

    heartbeat.onPhase(undefined);
    await vi.advanceTimersByTimeAsync(10);
    expect(beat).toHaveBeenCalledTimes(3);
    heartbeat.stop();
  });

  // Admitted covers the operator retrying a pod create for up to five minutes.
  it.each(["Pending", "Admitted", "Scheduling", "Restoring"])(
    "beats while the Runner is %s",
    async (phase) => {
      const beat = vi.fn(async () => {});
      const heartbeat = restoreHeartbeat(beat, 10);

      heartbeat.onPhase(phase);
      await vi.advanceTimersByTimeAsync(25);
      expect(beat).toHaveBeenCalledTimes(2);
      heartbeat.stop();
    }
  );

  it.each(["Failed", "Succeeded"])("stops when the Runner ends %s", async (phase) => {
    const beat = vi.fn(async () => {});
    const heartbeat = restoreHeartbeat(beat, 10);

    heartbeat.onPhase("Restoring");
    heartbeat.onPhase(phase);
    await vi.advanceTimersByTimeAsync(100);
    expect(beat).not.toHaveBeenCalled();
  });

  it("stops when the watch ends", async () => {
    const beat = vi.fn(async () => {});
    const heartbeat = restoreHeartbeat(beat, 10);

    heartbeat.onPhase("Restoring");
    heartbeat.stop();
    await vi.advanceTimersByTimeAsync(100);
    expect(beat).not.toHaveBeenCalled();
  });
});

describe("RunCrdWorkloadManager.suspend", () => {
  function manager(snapshots = { enabled: true, delayMs: 5_000, dispatchLimit: 10 }) {
    return new RunCrdWorkloadManager({
      workloadApiProtocol: "http",
      workloadApiPort: 8020,
      namespace: "v4-runs",
      nodeName: "node-a",
      runtime: "microvm",
      snapshots,
      suspendPollMs: 1,
      suspendTimeoutMs: 200,
    });
  }

  function runner(status: Record<string, unknown>) {
    return { metadata: { name: "runner-abc123" }, status };
  }

  const taken = runner({
    phase: "Suspending",
    suspend: { request: "snapshot_abc", snapshotID: "snap-1", node: "node-a" },
    conditions: [{ type: "Suspended", status: "True", reason: "SnapshotTaken", message: "m" }],
  });

  beforeEach(() => {
    getRunner.mockReset();
    getRunner.mockResolvedValue(owned);
    patchObject.mockReset();
    patchObject.mockResolvedValue({});
  });

  const target = {
    runnerId: "runner-abc123",
    runFriendlyId: "run_abc",
    snapshotFriendlyId: "snapshot_abc",
    owner: { envId: "env_1" },
  };
  const owner = { envId: "env_1", deploymentFriendlyId: "deployment_1" };
  const owned = {
    metadata: { name: "runner-abc123" },
    spec: { owner: { envID: "env_1" }, deployment: { friendlyID: "deployment_1" } },
  };

  it("asks on the Runner's annotation, named by the snapshot", async () => {
    await expect(manager().requestSuspend(target)).resolves.toEqual({ ok: true });

    const [object, , , , , strategy] = patchObject.mock.calls[0]!;
    expect(object).toEqual({
      apiVersion: "compute.trigger.dev/v1alpha1",
      kind: "Runner",
      metadata: {
        name: "runner-abc123",
        namespace: "v4-runs",
        annotations: { [SUSPEND_ANNOTATION]: "snapshot_abc", [SUSPEND_RUN_ANNOTATION]: "run_abc" },
      },
    });
    expect(strategy).toBe("application/merge-patch+json");
  });

  it("marks a request submitted on the Runner's annotation", async () => {
    await manager().markSuspendSubmitted(target);

    const [object, , , , , strategy] = patchObject.mock.calls[0]!;
    expect(object.metadata).toEqual({
      name: "runner-abc123",
      namespace: "v4-runs",
      annotations: { [SUSPEND_SUBMITTED_ANNOTATION]: "snapshot_abc" },
    });
    expect(strategy).toBe("application/merge-patch+json");
  });

  it("reads one Runner's answered suspend not yet submitted", async () => {
    const annotations = {
      [SUSPEND_ANNOTATION]: "snapshot_abc",
      [SUSPEND_RUN_ANNOTATION]: "run_abc",
    };
    getRunner.mockResolvedValue({ ...taken, metadata: { name: "runner-abc123", annotations } });

    await expect(manager().publishedSuspendOf("runner-abc123")).resolves.toMatchObject({
      snapshotFriendlyId: "snapshot_abc",
      outcome: { ok: true, location: "node-a/snap-1" },
    });
  });

  it("lists the answered suspends not yet submitted on this node", async () => {
    const annotations = {
      [SUSPEND_ANNOTATION]: "snapshot_abc",
      [SUSPEND_RUN_ANNOTATION]: "run_abc",
    };
    const placedOn = (node: string) => ({ ...taken.status, placement: { node } });
    listRunners.mockResolvedValue({
      items: [
        { metadata: { name: "runner-abc123", annotations }, status: placedOn("node-a") },
        { metadata: { name: "runner-elsewhere", annotations }, status: placedOn("node-b") },
        { metadata: { name: "runner-unplaced", annotations }, status: taken.status },
        {
          metadata: { name: "runner-idle" },
          status: { phase: "Running", placement: { node: "node-a" } },
        },
      ],
    });

    await expect(manager().publishedSuspends()).resolves.toEqual([
      {
        runnerId: "runner-abc123",
        runFriendlyId: "run_abc",
        snapshotFriendlyId: "snapshot_abc",
        outcome: { ok: true, location: "node-a/snap-1" },
      },
    ]);
    expect(listRunners).toHaveBeenCalledWith(
      expect.objectContaining({ namespace: "v4-runs", plural: "runners" })
    );
  });

  it("annotates a Runner the caller's deployment owns", async () => {
    getRunner.mockResolvedValue(owned);

    await expect(manager().validateSuspend({ ...target, owner })).resolves.toEqual({ ok: true });
  });

  it.each([
    ["environment", { ...owner, envId: "env_2" }],
    ["deployment", { ...owner, deploymentFriendlyId: "deployment_2" }],
  ])("refuses a Runner from another %s", async (_what, caller) => {
    getRunner.mockResolvedValue(owned);

    await expect(manager().validateSuspend({ ...target, owner: caller })).resolves.toEqual({
      ok: false,
      error: "the Runner belongs to another deployment",
    });
    expect(patchObject).not.toHaveBeenCalled();
  });

  it.each([null, { code: 404 }])(
    "distinguishes a missing Runner from an ownership refusal",
    async (missing) => {
      if (missing) getRunner.mockRejectedValue(missing);
      else getRunner.mockResolvedValue(null);
      await expect(manager().validateSuspend(target)).resolves.toEqual({
        ok: false,
        error: "the Runner was not found",
      });
      expect(patchObject).not.toHaveBeenCalled();
    }
  );

  it("fails when the request cannot be made", async () => {
    patchObject.mockRejectedValue(new Error("forbidden"));

    await expect(manager().requestSuspend(target)).resolves.toEqual({
      ok: false,
      error: "suspend request failed: forbidden",
    });
  });

  it("waits for the operator's answer and returns the snapshot", async () => {
    getRunner
      .mockResolvedValueOnce(runner({ phase: "Running" }))
      .mockRejectedValueOnce({ code: 500 })
      .mockResolvedValueOnce(
        runner({
          phase: "Suspending",
          suspend: { request: "snapshot_abc" },
          conditions: [{ type: "Suspended", status: "Unknown", reason: "SnapshotRequested" }],
        })
      )
      .mockResolvedValue(taken);

    await expect(manager().awaitSuspend(target)).resolves.toEqual({
      ok: true,
      location: "node-a/snap-1",
    });
    expect(getRunner).toHaveBeenCalledTimes(4);
  });

  it("fails when the Runner is gone", async () => {
    getRunner.mockRejectedValue({ code: 404 });
    await expect(manager().awaitSuspend(target)).resolves.toEqual({
      ok: false,
      error: "the Runner no longer exists",
    });
  });

  it.each([400, 401, 403, 422])("gives up on a %i reading the Runner", async (code) => {
    getRunner.mockRejectedValue(Object.assign(new Error(`HTTP ${code}`), { code }));
    await expect(manager().awaitSuspend(target)).resolves.toEqual({
      ok: false,
      error: `Runner read failed: HTTP ${code}`,
    });
    expect(getRunner).toHaveBeenCalledTimes(1);
  });

  it("says so when no operator takes the request up", async () => {
    getRunner.mockResolvedValue(runner({ phase: "Running" }));
    await expect(manager().awaitSuspend(target)).resolves.toEqual({
      ok: false,
      error:
        "the operator did not take up the suspend within 200ms; is a suspend-capable operator running?",
    });
  });

  it("restarts the wait once the operator takes the request up", async () => {
    const pending = runner({
      phase: "Suspending",
      suspend: { request: "snapshot_abc" },
      conditions: [{ type: "Suspended", status: "Unknown", reason: "SnapshotRequested" }],
    });
    const start = Date.now();
    getRunner.mockImplementation(async () =>
      Date.now() - start < 150 ? runner({ phase: "Running" }) : pending
    );

    await expect(manager().awaitSuspend(target)).resolves.toEqual({
      ok: false,
      error: "no suspend outcome within 200ms of the operator taking it up",
    });
    expect(Date.now() - start).toBeGreaterThanOrEqual(350);
  });

  it("fails once a later request displaces one the operator took up", async () => {
    const answering = (request: string) =>
      runner({
        phase: "Suspending",
        suspend: { request },
        conditions: [{ type: "Suspended", status: "Unknown", reason: "SnapshotRequested" }],
      });
    getRunner
      .mockResolvedValueOnce(answering("snapshot_abc"))
      .mockResolvedValue(answering("snapshot_later"));

    await expect(manager().awaitSuspend(target)).resolves.toEqual({
      ok: false,
      error: "displaced by a later suspend request",
    });
    expect(getRunner).toHaveBeenCalledTimes(2);
  });

  it("keeps waiting behind an earlier request not yet answered", async () => {
    getRunner
      .mockResolvedValueOnce(
        runner({ phase: "Suspending", suspend: { request: "snapshot_older" } })
      )
      .mockResolvedValue(taken);

    await expect(manager().awaitSuspend(target)).resolves.toEqual({
      ok: true,
      location: "node-a/snap-1",
    });
  });

  it("is enabled only under microvm with snapshots on", () => {
    expect(manager().snapshotsEnabled).toBe(true);
    expect(manager({ enabled: false, delayMs: 0, dispatchLimit: 1 }).snapshotsEnabled).toBe(false);
    const container = new RunCrdWorkloadManager({
      workloadApiProtocol: "http",
      workloadApiPort: 8020,
      namespace: "v4-runs",
      nodeName: "node-a",
      runtime: "container",
      snapshots: { enabled: true, delayMs: 0, dispatchLimit: 1 },
    });
    expect(container.snapshotsEnabled).toBe(false);
  });
});

describe("suspendOutcome", () => {
  const request = "snapshot_abc";

  it("waits while the operator has not answered this request", () => {
    expect(suspendOutcome({ status: { phase: "Running" } }, request)).toBeUndefined();
    expect(
      suspendOutcome(
        {
          status: {
            phase: "Suspending",
            suspend: { request: "snapshot_older", snapshotID: "snap-0" },
            conditions: [{ type: "Suspended", status: "True" }],
          },
        },
        request
      )
    ).toBeUndefined();
  });

  it("reports a failed or refused suspend with its reason", () => {
    const outcome = suspendOutcome(
      {
        status: {
          phase: "Running",
          suspend: { request },
          conditions: [
            { type: "Suspended", status: "False", reason: "SnapshotFailed", message: "boom" },
          ],
        },
      },
      request
    );
    expect(outcome).toEqual({ ok: false, error: "SnapshotFailed: boom" });
  });

  it("waits for the node as well as the snapshot id", () => {
    const answered = (suspend: Record<string, string>) =>
      suspendOutcome(
        {
          status: {
            phase: "Suspending",
            suspend: { request, ...suspend },
            conditions: [{ type: "Suspended", status: "True" }],
          },
        },
        request
      );
    expect(answered({ snapshotID: "snap-1" })).toBeUndefined();
    expect(answered({ snapshotID: "snap-1", node: "node-a" })).toEqual({
      ok: true,
      location: "node-a/snap-1",
    });
  });

  it("gives up on a Runner that ended without answering", () => {
    expect(suspendOutcome({ status: { phase: "Failed" } }, request)).toMatchObject({ ok: false });
  });
});

describe("publishedSuspend", () => {
  const status = {
    phase: "Suspending",
    suspend: { request: "snapshot_abc", snapshotID: "snap-1", node: "node-a" },
    conditions: [{ type: "Suspended", status: "True" }],
  };
  const runner = (annotations: Record<string, string>, s: Record<string, unknown> = status) => ({
    metadata: { name: "runner-abc123", annotations },
    status: s,
  });
  const requested = { [SUSPEND_ANNOTATION]: "snapshot_abc", [SUSPEND_RUN_ANNOTATION]: "run_abc" };

  it("returns an answered request the platform has not accepted", () => {
    expect(
      publishedSuspend({
        ...runner(requested),
        spec: { owner: { envID: "env_1" } },
      })
    ).toEqual({
      runnerId: "runner-abc123",
      runFriendlyId: "run_abc",
      snapshotFriendlyId: "snapshot_abc",
      outcome: { ok: true, location: "node-a/snap-1" },
      environmentId: "env_1",
    });
  });

  it("returns a failed answer too, so the platform stops waiting", () => {
    const failed = {
      phase: "Running",
      suspend: { request: "snapshot_abc" },
      conditions: [
        { type: "Suspended", status: "False", reason: "SnapshotFailed", message: "boom" },
      ],
    };
    expect(publishedSuspend(runner(requested, failed))?.outcome).toEqual({
      ok: false,
      error: "SnapshotFailed: boom",
    });
  });

  it("skips a request already submitted", () => {
    expect(
      publishedSuspend(runner({ ...requested, [SUSPEND_SUBMITTED_ANNOTATION]: "snapshot_abc" }))
    ).toBeUndefined();
  });

  it("returns a newer request when only an older one was submitted", () => {
    expect(
      publishedSuspend(runner({ ...requested, [SUSPEND_SUBMITTED_ANNOTATION]: "snapshot_older" }))
    ).toMatchObject({ snapshotFriendlyId: "snapshot_abc" });
  });

  it("skips a request still in flight", () => {
    const pending = { phase: "Suspending", suspend: { request: "snapshot_abc" } };
    expect(publishedSuspend(runner(requested, pending))).toBeUndefined();
  });

  it("skips a request that names no run", () => {
    expect(publishedSuspend(runner({ [SUSPEND_ANNOTATION]: "snapshot_abc" }))).toBeUndefined();
  });
});

describe("checkpoint locations", () => {
  it("round-trip the node and the snapshot", () => {
    const restore = { node: "ip-10-0-1-2.ec2.internal", snapshotID: "6f1c2a9e-snap" };
    expect(parseCheckpointLocation(checkpointLocation(restore))).toEqual(restore);
  });

  it.each(["", "snap", "/snap", "node/", "a/b/c", "foo://bar-123", "Node/snap", "node/-snap"])(
    "refuse %j",
    (location) => {
      expect(() => parseCheckpointLocation(location)).toThrow();
    }
  );
});

describe("reportTemplateKeyRefusal", () => {
  function report(result: Awaited<ReturnType<RestoreOutcomeReport>> = { success: true }) {
    return vi.fn<RestoreOutcomeReport>(async () => result);
  }

  it("moves a cold start without a key to the fallback lane", async () => {
    const r = report();

    await expect(reportTemplateKeyRefusal({ runtime: "microvm" }, r)).resolves.toEqual({
      outcome: "fallback",
      reason: "TemplateKeyMissing",
      result: "ok",
    });
    expect(r).toHaveBeenCalledWith({ outcome: "fallback", reason: "TemplateKeyMissing" });
  });

  // A resume can only be restored on the lane that took its snapshot.
  it("fails a resume without a key", async () => {
    const r = report();

    await expect(
      reportTemplateKeyRefusal({ runtime: "microvm", checkpoint: { type: "COMPUTE" } }, r)
    ).resolves.toMatchObject({ outcome: "fail", reason: "TemplateKeyMissing", result: "ok" });
    expect(r).toHaveBeenCalledWith({ outcome: "fail", reason: "TemplateKeyMissing" });
  });

  it.each([
    ["uppercase", TEMPLATE_KEY.toUpperCase()],
    ["short", TEMPLATE_KEY.slice(1)],
    ["prefixed", `sha256:${TEMPLATE_KEY}`],
    ["empty", ""],
  ])("treats a %s key as malformed", async (_, templateKey) => {
    const r = report();

    await expect(
      reportTemplateKeyRefusal({ runtime: "microvm", templateKey }, r)
    ).resolves.toMatchObject({ outcome: "fallback", reason: "TemplateKeyMalformed" });
    expect(r).toHaveBeenCalledWith({ outcome: "fallback", reason: "TemplateKeyMalformed" });
  });

  it("reports nothing for a valid key", async () => {
    const r = report();

    await expect(
      reportTemplateKeyRefusal(
        { runtime: "microvm", templateKey: TEMPLATE_KEY, checkpoint: { type: "COMPUTE" } },
        r
      )
    ).resolves.toBeUndefined();
    expect(r).not.toHaveBeenCalled();
  });

  it("reports nothing for a resume the checkpoint client restores", async () => {
    const reports: unknown[] = [];

    await expect(
      reportTemplateKeyRefusal(
        { runtime: "microvm", checkpoint: { type: "DOCKER" } },
        async (body) => {
          reports.push(body);
          return { success: true };
        }
      )
    ).resolves.toBeUndefined();
    expect(reports).toEqual([]);
  });

  it("reports nothing on the container lane", async () => {
    const r = report();

    await expect(reportTemplateKeyRefusal({ runtime: "container" }, r)).resolves.toBeUndefined();
    expect(r).not.toHaveBeenCalled();
  });

  it("tells a conflict from a failed report", async () => {
    await expect(
      reportTemplateKeyRefusal(
        { runtime: "microvm" },
        report({ success: false, error: "moved on", statusCode: 409 })
      )
    ).resolves.toMatchObject({ result: "conflict" });
    await expect(
      reportTemplateKeyRefusal(
        { runtime: "microvm" },
        report({ success: false, error: "unavailable", statusCode: 503 })
      )
    ).resolves.toMatchObject({ result: "error", error: "unavailable" });
  });
});

describe("runnerStartFailure", () => {
  const message = `template ${TEMPLATE_KEY} is not available on node node-a: not in the store`;

  function failedRunner(
    reason: string,
    overrides: {
      labels?: Record<string, string>;
      bootstrap?: object | null;
    } = {}
  ) {
    return {
      metadata: {
        name: "runner-abc123",
        uid: "uid-a",
        ...(overrides.labels ? { labels: overrides.labels } : {}),
      },
      spec:
        overrides.bootstrap === null
          ? {}
          : {
              bootstrap: overrides.bootstrap ?? {
                runFriendlyID: "run_abc123",
                snapshotFriendlyID: "snapshot_abc",
                dequeuedAt: "2026-08-27T03:00:00.000Z",
              },
              owner: { envID: "env_abc" },
            },
      status: {
        phase: "Failed",
        conditions: [{ type: "Failed", status: "True", reason, message }],
      },
    };
  }

  it("names the run and dequeue of a cold start whose template is missing", () => {
    expect(runnerStartFailure(failedRunner("TemplateNotFound"))).toEqual({
      runnerId: "runner-abc123",
      runFriendlyId: "run_abc123",
      snapshotFriendlyId: "snapshot_abc",
      environmentId: "env_abc",
      outcome: {
        ok: false,
        reason: "TemplateNotFound",
        error: `TemplateNotFound: ${message}`,
        message,
        uid: "uid-a",
      },
    });
  });

  it("names a cold start whose node takes no new VMs", () => {
    expect(runnerStartFailure(failedRunner("NodeTakesNoNewVMs"))?.outcome.reason).toBe(
      "NodeTakesNoNewVMs"
    );
  });

  // The restore watch settles a resume; reporting it here as well would requeue it twice.
  it("leaves a resume to the restore watch", () => {
    expect(
      runnerStartFailure(failedRunner("TemplateNotFound", { labels: { [RESTORE_LABEL]: "true" } }))
    ).toBeUndefined();
  });

  // A bad image or a crash would fail the same way on any node.
  it.each(["StartError", "ContainerFailed", "PodStartTimeout", "OOMKilled"])(
    "leaves a cold start that failed with %s alone",
    (reason) => {
      expect(runnerStartFailure(failedRunner(reason))).toBeUndefined();
    }
  );

  it("ignores a Runner that has not failed", () => {
    expect(
      runnerStartFailure({ ...failedRunner("TemplateNotFound"), status: { phase: "Pending" } })
    ).toBeUndefined();
  });

  it("ignores a Runner with no dequeue to report against", () => {
    expect(
      runnerStartFailure(failedRunner("TemplateNotFound", { bootstrap: null }))
    ).toBeUndefined();
    expect(
      runnerStartFailure(
        failedRunner("TemplateNotFound", { bootstrap: { runFriendlyID: "run_abc123" } })
      )
    ).toBeUndefined();
  });
});
