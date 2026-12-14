import type {
  DeploymentCheckDecision,
  DeploymentCheckDecisionInput,
  DeploymentCheckInput,
  DeploymentCheckResult,
  DeploymentChecksController,
} from "@trigger.dev/plugins";
import { Logger } from "@trigger.dev/core/logger";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import {
  DEPLOYMENT_CHECK_UNAVAILABLE_MESSAGE,
  deploymentCheckTelemetry,
  deploymentRefusedMessage,
  gateDeployment,
  withResolvedDigest,
  type DeploymentGateDependencies,
  type DeploymentGateResult,
} from "~/v3/deploymentChecks.server";
import type { ResolvedImage } from "~/v3/services/verifyDeploymentImage.server";
import { histogramCount, latestMetrics, metricSum } from "./otlpMetrics.helpers";
import { createInMemoryMetrics } from "./utils/tracing";

const DIGEST = `sha256:${"a".repeat(64)}`;
const OTHER = `sha256:${"b".repeat(64)}`;
const OCI = "application/vnd.oci.image.manifest.v1+json";
const GATE: DeploymentCheckDecision = { plan: "gate", selectedBy: "org_override" };
const IMAGE = {
  manifest: '{"schemaVersion":2}',
  mediaType: OCI,
  blobUrls: { [DIGEST]: "https://layers.s3.us-east-1.amazonaws.com/a" },
};
const READ = { kind: "read", image: IMAGE } as const;
const READ_RETRY = { kind: "retry", reason: "timed out after 20000 ms" } as const;
const PASS: DeploymentCheckResult = { outcome: "pass", id: "check_1", retryable: false };
const REFUSED = {
  kind: "refuse",
  error: { name: "DeploymentFailed", message: deploymentRefusedMessage("deployment_abc123") },
};
const CHECKED = {
  kind: "proceed",
  checked: true,
  imageDigest: DIGEST,
  machineImageReferences: [],
};
const TRY_AGAIN = {
  kind: "refuse",
  error: { name: "DeploymentFailed", message: DEPLOYMENT_CHECK_UNAVAILABLE_MESSAGE },
};

const deployment = {
  id: "deployment_internal_1",
  friendlyId: "deployment_abc123",
  imageReference: "registry.example.com/deployments/proj_test:20260101.1.prod",
  type: "MANAGED",
  organizationId: "org_1",
  projectRef: "proj_test",
};

/**
 * A plugin with a fixed decision that answers checks in turn (the last answer repeats) and keeps
 * what it was asked.
 */
function plugin(
  decision: DeploymentCheckDecision | Error = GATE,
  ...results: DeploymentCheckResult[]
) {
  const answers = results.length > 0 ? results : [PASS];
  const checks: DeploymentCheckInput[] = [];
  const decideInputs: DeploymentCheckDecisionInput[] = [];
  let decided = 0;
  const controller: DeploymentChecksController = {
    // Plugin reasons the count may name; tests use made-up ones. Listing a webapp label doesn't
    // let a plugin use it.
    reasons: ["test_busy", "test_blocked", "image_missing", "webapp_error"],
    async decide(input) {
      decideInputs.push(input);
      decided++;
      if (decision instanceof Error) throw decision;
      return decision;
    },
    async check(input) {
      checks.push(input);
      return answers[Math.min(checks.length, answers.length) - 1]!;
    },
  };
  return { controller, checks, decideInputs, decided: () => decided };
}

function deps(
  controller: DeploymentChecksController | null,
  overrides: Partial<DeploymentGateDependencies> & { resolved?: ResolvedImage } = {}
) {
  const metrics = createInMemoryMetrics();
  const extended: string[] = [];
  const { resolved = { kind: "found", digest: DIGEST, mediaType: OCI }, ...rest } = overrides;
  return {
    metrics,
    extended,
    value: {
      controller,
      canRun: () => true,
      resolveImage: async () => resolved,
      readImage: async () => READ,
      extendTimeout: async (deploymentId: string) => {
        extended.push(deploymentId);
      },
      telemetry: deploymentCheckTelemetry(metrics.meter),
      ...rest,
    } satisfies DeploymentGateDependencies,
  };
}

async function decisions(
  metrics: ReturnType<typeof createInMemoryMetrics>,
  attributes: Record<string, string> = {}
) {
  return metricSum(await latestMetrics(metrics), "deployment_checks.decisions_total", attributes);
}

describe("gateDeployment", () => {
  it("continues a deploy the plugin doesn't select at finalize", async () => {
    // Catches: such a deploy waiting, refused, or its timeout moved.
    for (const decision of [
      { plan: "shadow", selectedBy: "sampled" } as const,
      { plan: "skip", selectedBy: "not_sampled" } as const,
      { plan: "shadow", selectedBy: "org_override" } as const,
    ]) {
      const p = plugin(decision);
      const d = deps(p.controller);
      expect(await gateDeployment(deployment, DIGEST, d.value)).toEqual({
        kind: "proceed",
        checked: false,
      });
      expect(p.checks).toHaveLength(0);
      expect(d.extended).toEqual([]);
      expect(await decisions(d.metrics)).toBe(0);
      // Finalize passes the stage it asks from.
      expect(p.decideInputs).toEqual([expect.objectContaining({ stage: "finalize" })]);
    }
  });

  it("checks the digest the tag resolves to, and continues on a passing outcome", async () => {
    // Catches: the check reading the client's digest, the image not sent, or a passing outcome refused.
    for (const outcome of ["pass", "flagged"] as const) {
      const p = plugin(GATE, { outcome, id: "check_1", retryable: false });
      const d = deps(p.controller);
      expect(await gateDeployment(deployment, DIGEST, d.value)).toEqual(CHECKED);
      expect(p.checks).toEqual([
        {
          organizationId: "org_1",
          projectRef: "proj_test",
          deploymentId: "deployment_internal_1",
          imageDigest: DIGEST,
          image: IMAGE,
          decision: GATE,
          stage: "finalize",
        },
      ]);
      expect(await decisions(d.metrics, { mode: "gate", outcome, stage: "finalize" })).toBe(1);
    }
  });

  it("extends the timeout once before the check", async () => {
    // Catches: the deployment timing out during the step, or a timeout that couldn't be extended
    // failing the deploy.
    const p = plugin();
    const d = deps(p.controller);
    await gateDeployment(deployment, DIGEST, d.value);
    expect(d.extended).toEqual(["deployment_internal_1"]);

    const refused = deps(
      plugin(GATE, { outcome: "fail", id: "check_1", retryable: false }).controller
    );
    await gateDeployment(deployment, DIGEST, refused.value);
    expect(refused.extended).toEqual(["deployment_internal_1"]);

    const failing = deps(plugin().controller, {
      extendTimeout: async () => {
        throw new Error("queue down");
      },
    });
    expect(await gateDeployment(deployment, DIGEST, failing.value)).toMatchObject({
      kind: "proceed",
      checked: true,
    });
  });

  it("checks the tag's digest when the client reported none", async () => {
    const p = plugin();
    const result = await gateDeployment(deployment, undefined, deps(p.controller).value);
    expect(result).toEqual(CHECKED);
    expect(p.checks[0]?.imageDigest).toBe(DIGEST);
  });

  it("refuses a failed check with the generic message and the deployment's ID", async () => {
    // Catches: a refused deploy going on, or a message that says why.
    const p = plugin(GATE, { outcome: "fail", id: "check_1", retryable: false });
    const { value, metrics } = deps(p.controller);
    expect(await gateDeployment(deployment, DIGEST, value)).toEqual(REFUSED);
    expect(deploymentRefusedMessage("deployment_abc123")).toBe(
      "This deployment could not be completed. If you think this is a mistake, contact support and provide the ID: deployment_abc123."
    );
    expect(await decisions(metrics, { mode: "gate", outcome: "fail", stage: "finalize" })).toBe(1);
  });

  it("retries once on a temporary failure", async () => {
    // Catches: a temporary failure failing the deploy, so the user has to build it again.
    const p = plugin(GATE, { outcome: "unavailable", id: "check_1", retryable: true }, PASS);
    const result = await gateDeployment(deployment, DIGEST, deps(p.controller).value);
    expect(result).toEqual(CHECKED);
    expect(p.checks).toHaveLength(2);
  });

  it("refuses when the check has no answer, with a message that depends on whether retrying may help", async () => {
    // Catches: the deploy going on, a third try, a retry of an answer that won't change, or asking
    // the user to retry what fails every time.
    const mayChange = plugin(GATE, { outcome: "unavailable", id: "check_1", retryable: true });
    const d = deps(mayChange.controller);
    expect(await gateDeployment(deployment, DIGEST, d.value)).toEqual(TRY_AGAIN);
    expect(mayChange.checks).toHaveLength(2);
    expect(
      await decisions(d.metrics, { mode: "gate", outcome: "unavailable", stage: "finalize" })
    ).toBe(1);

    const final = plugin(GATE, { outcome: "unavailable", id: "check_1", retryable: false });
    expect(await gateDeployment(deployment, DIGEST, deps(final.controller).value)).toEqual(REFUSED);
    expect(final.checks).toHaveLength(1);
  });

  it("refuses a reported digest that doesn't match the tag", async () => {
    // Catches: a check on a digest other than the one the deployment is stored with.
    const p = plugin();
    const result = await gateDeployment(deployment, OTHER, deps(p.controller).value);
    expect(result).toEqual(REFUSED);
    expect(p.checks).toHaveLength(0);
  });

  it("ignores a malformed reported digest", async () => {
    // Catches: a malformed reported digest refusing the deploy.
    for (const reported of ["not-a-digest", `SHA256:${"A".repeat(64)}`]) {
      const p = plugin();
      const result = await gateDeployment(deployment, reported, deps(p.controller).value);
      expect(result).toEqual(CHECKED);
    }
  });

  it("refuses a manifest type that isn't accepted", async () => {
    // Catches: a deploy finalized with a manifest type that isn't accepted.
    for (const mediaType of [
      "application/vnd.oci.image.index.v1+json",
      "application/vnd.docker.distribution.manifest.list.v2+json",
      undefined,
    ]) {
      const p = plugin();
      const resolved: ResolvedImage = { kind: "found", digest: DIGEST, mediaType };
      const result = await gateDeployment(
        deployment,
        DIGEST,
        deps(p.controller, { resolved }).value
      );
      expect(result).toEqual(REFUSED);
      expect(p.checks).toHaveLength(0);
    }
  });

  it("refuses when the tag can't be looked up, or the deployment has no image", async () => {
    // Catches: the deploy going on when its image can't be found.
    for (const resolved of [{ kind: "missing" }, { kind: "unknown" }] as const) {
      const p = plugin();
      const result = await gateDeployment(
        deployment,
        DIGEST,
        deps(p.controller, { resolved }).value
      );
      expect(result).toEqual(TRY_AGAIN);
      expect(p.checks).toHaveLength(0);
    }
    const p = plugin();
    const noImage = await gateDeployment(
      { ...deployment, imageReference: null },
      DIGEST,
      deps(p.controller).value
    );
    expect(noImage).toEqual(REFUSED);
  });

  it("refuses when anything in the check throws", async () => {
    // Catches: an error letting the deploy go on, or failing finalize with a 500.
    const p = plugin();
    const result = await gateDeployment(
      deployment,
      DIGEST,
      deps(p.controller, {
        readImage: async () => {
          throw new Error("registry down");
        },
      }).value
    );
    expect(result).toEqual(TRY_AGAIN);
  });

  it("counts each gate decision under its reason, bounded by the plugin's own list", async () => {
    // Catches: a no-answer the image caused counted like a scanner outage, the webapp's own
    // failure counted as the plugin's `error`, a plugin's reason counted when it isn't listed or is
    // one of the webapp's labels, or one counted as is (unbounded).
    const count = (d: ReturnType<typeof deps>, reason: string) =>
      decisions(d.metrics, { mode: "gate", stage: "finalize", reason });

    const passed = deps(plugin(GATE).controller);
    expect(await gateDeployment(deployment, DIGEST, passed.value)).toEqual(CHECKED);
    expect(await count(passed, "none")).toBe(1);

    const busy: DeploymentCheckResult = {
      outcome: "unavailable",
      id: "check_1",
      retryable: true,
      reason: "test_busy",
    };
    const noAnswer = deps(plugin(GATE, busy).controller);
    expect(await gateDeployment(deployment, DIGEST, noAnswer.value)).toEqual(TRY_AGAIN);
    expect(await count(noAnswer, "test_busy")).toBe(1);

    for (const reason of ["test_unlisted", "Not a label!", "image_missing", "webapp_error"]) {
      const odd = deps(
        plugin(GATE, { outcome: "fail", id: "check_1", retryable: false, reason }).controller
      );
      expect(await gateDeployment(deployment, DIGEST, odd.value)).toEqual(REFUSED);
      expect(await count(odd, "other")).toBe(1);
    }

    // A refusal without a reason isn't counted like a pass.
    const unexplained = deps(
      plugin(GATE, { outcome: "fail", id: "check_1", retryable: false }).controller
    );
    expect(await gateDeployment(deployment, DIGEST, unexplained.value)).toEqual(REFUSED);
    expect(await count(unexplained, "other")).toBe(1);

    // Only the first 32 reasons a plugin lists are counted by name.
    const many = Array.from({ length: 40 }, (_, i) => `test_reason_${i}`);
    for (const [reason, label] of [
      ["test_reason_31", "test_reason_31"],
      ["test_reason_32", "other"],
    ] as const) {
      const capped = deps({
        reasons: many,
        decide: async () => GATE,
        check: async () => ({ outcome: "fail", id: "check_1", retryable: false, reason }),
      });
      expect(await gateDeployment(deployment, DIGEST, capped.value)).toEqual(REFUSED);
      expect(await count(capped, label)).toBe(1);
    }

    const missing = deps(plugin().controller, { resolved: { kind: "missing" } });
    expect(await gateDeployment(deployment, DIGEST, missing.value)).toEqual(TRY_AGAIN);
    expect(await count(missing, "image_missing")).toBe(1);

    const thrown = deps(plugin().controller, {
      readImage: async () => {
        throw new Error("registry down");
      },
    });
    expect(await gateDeployment(deployment, DIGEST, thrown.value)).toEqual(TRY_AGAIN);
    expect(await count(thrown, "webapp_error")).toBe(1);
    expect(await count(thrown, "error")).toBe(0);
  });

  it("continues and records a failed decision", async () => {
    // Catches: a failed decision blocking every deploy, or going unrecorded.
    const broken = plugin(new Error("decide broke"));
    const d = deps(broken.controller);
    expect(await gateDeployment(deployment, DIGEST, d.value)).toEqual({
      kind: "proceed",
      checked: false,
    });
    expect(broken.checks).toHaveLength(0);
    expect(d.extended).toEqual([]);
    expect(
      await decisions(d.metrics, {
        mode: "skip",
        selected_by: "decision_failed",
        outcome: "skipped",
        stage: "finalize",
        reason: "none",
      })
    ).toBe(1);
    expect(await decisions(d.metrics, { mode: "gate" })).toBe(0);

    const odd = plugin({ plan: "unknown", selectedBy: "sampled" } as never);
    const o = deps(odd.controller);
    expect(await gateDeployment(deployment, DIGEST, o.value)).toEqual({
      kind: "proceed",
      checked: false,
    });
    expect(odd.checks).toHaveLength(0);
    expect(await decisions(o.metrics, { selected_by: "decision_failed" })).toBe(1);

    const unlabelled = plugin({ plan: "gate" } as never);
    const u = deps(unlabelled.controller);
    expect(await gateDeployment(deployment, DIGEST, u.value)).toEqual({
      kind: "proceed",
      checked: false,
    });
    expect(unlabelled.checks).toHaveLength(0);
    expect(await decisions(u.metrics, { selected_by: "decision_failed" })).toBe(1);
  });

  it("records decisions made without the org's settings", async () => {
    // Catches: such decisions left out of the metrics.
    for (const selectedBy of ["settings_unavailable", "org_not_found"]) {
      const p = plugin({ plan: "skip", selectedBy });
      const d = deps(p.controller);
      expect(await gateDeployment(deployment, DIGEST, d.value)).toEqual({
        kind: "proceed",
        checked: false,
      });
      expect(
        await decisions(d.metrics, {
          selected_by: selectedBy,
          outcome: "skipped",
          stage: "finalize",
          reason: "none",
        })
      ).toBe(1);
    }
  });

  it("never checks without the image: reads once more, then says deploy again", async () => {
    // Catches: a check sent without the image, or a read that may work next time refusing for good
    // or retried without end.
    const p = plugin();
    const reads: unknown[] = [];
    const d = deps(p.controller, {
      readImage: async (input) => {
        reads.push(input);
        return READ_RETRY;
      },
    });
    expect(await gateDeployment(deployment, DIGEST, d.value)).toEqual(TRY_AGAIN);
    // Read twice, each time for the digest the gate resolved, in the project's own repository.
    const input = {
      imageReference: deployment.imageReference,
      imageDigest: DIGEST,
      projectRef: deployment.projectRef,
      isV4Deployment: true,
    };
    expect(reads).toEqual([input, input]);
    expect(p.checks).toHaveLength(0);
    expect(
      await decisions(d.metrics, { mode: "gate", outcome: "unavailable", stage: "finalize" })
    ).toBe(1);

    // A read that works the second time is checked as usual.
    const q = plugin();
    let second = 0;
    const e = deps(q.controller, { readImage: async () => (second++ === 0 ? READ_RETRY : READ) });
    expect(await gateDeployment(deployment, DIGEST, e.value)).toMatchObject({ kind: "proceed" });
    expect(q.checks).toHaveLength(1);
    expect(q.checks[0]?.image).toEqual(IMAGE);

    // A check with no answer worth retrying whose second read fails is still "deploy again".
    const r = plugin(GATE, { outcome: "unavailable", id: "check_1", retryable: true });
    let third = 0;
    const f = deps(r.controller, { readImage: async () => (third++ === 0 ? READ : READ_RETRY) });
    expect(await gateDeployment(deployment, DIGEST, f.value)).toEqual(TRY_AGAIN);
    expect(third).toBe(2);
    expect(r.checks).toHaveLength(1);
    expect(
      await decisions(f.metrics, { mode: "gate", outcome: "unavailable", stage: "finalize" })
    ).toBe(1);
  });

  it("refuses without a check when the image can't be read here, with the right message", async () => {
    // Catches: a deploy told to try again when it never can (an image over the caps, not the
    // project's own), one told to contact support when another host could read it, or a read
    // repeated for nothing.
    for (const [kind, outcome, refusal] of [
      ["unreadable", "fail", REFUSED],
      ["not_configured", "unavailable", TRY_AGAIN],
    ] as const) {
      const p = plugin();
      let reads = 0;
      const d = deps(p.controller, {
        readImage: async () => {
          reads++;
          return { kind, reason: "test" };
        },
      });
      expect(await gateDeployment(deployment, DIGEST, d.value)).toEqual(refusal);
      expect(reads).toBe(1);
      expect(p.checks).toHaveLength(0);
      expect(await decisions(d.metrics, { mode: "gate", outcome, stage: "finalize" })).toBe(1);
    }
  });

  it("checks each named machine's image, and refuses the deploy if any one doesn't pass", async () => {
    // Catches: a machine image going live unchecked, its check run on the wrong reference or
    // digest, a machine tag that points elsewhere than the checked digest, a failing machine image
    // letting the deploy go on, or a fail reported as "deploy again" because another image had no
    // answer.
    const machineTag = `${deployment.imageReference}.gpu`;
    const machineImages = [{ machineId: "gpu", imageReference: `${machineTag}@${OTHER}` }];
    const machineDeployment = { ...deployment, machineImages };
    const tags =
      (machineDigest: string): DeploymentGateDependencies["resolveImage"] =>
      async ({ imageReference }) => ({
        kind: "found",
        digest: imageReference === machineTag ? machineDigest : DIGEST,
        mediaType: OCI,
      });
    const reads: Array<{ imageReference: string; imageDigest: string }> = [];
    const readImage: DeploymentGateDependencies["readImage"] = async (input) => {
      reads.push({ imageReference: input.imageReference, imageDigest: input.imageDigest });
      return READ;
    };

    const p = plugin();
    expect(
      await gateDeployment(
        machineDeployment,
        DIGEST,
        deps(p.controller, { readImage, resolveImage: tags(OTHER) }).value
      )
    ).toEqual({ ...CHECKED, machineImageReferences: [`${machineTag}@${OTHER}`] });
    expect(reads).toEqual(
      expect.arrayContaining([
        { imageReference: deployment.imageReference, imageDigest: DIGEST },
        { imageReference: machineTag, imageDigest: OTHER },
      ])
    );
    expect(p.checks.map((check) => check.imageDigest).sort()).toEqual([DIGEST, OTHER].sort());

    const moved = plugin();
    expect(
      await gateDeployment(
        machineDeployment,
        DIGEST,
        deps(moved.controller, { resolveImage: tags(DIGEST) }).value
      )
    ).toEqual(REFUSED);
    expect(moved.checks).toHaveLength(0);

    // A missing tag listed first doesn't hide a later machine's mismatch.
    const twoMachines = {
      ...deployment,
      machineImages: [
        { machineId: "cpu", imageReference: `${deployment.imageReference}.cpu@${OTHER}` },
        ...machineImages,
      ],
    };
    const missingThenMoved: DeploymentGateDependencies["resolveImage"] = async ({
      imageReference,
    }) =>
      imageReference.endsWith(".cpu")
        ? { kind: "missing" }
        : { kind: "found", digest: DIGEST, mediaType: OCI };
    expect(
      await gateDeployment(
        twoMachines,
        DIGEST,
        deps(plugin().controller, { resolveImage: missingThenMoved }).value
      )
    ).toEqual(REFUSED);

    const verdicts = (byDigest: Record<string, DeploymentCheckResult>) => {
      const controller: DeploymentChecksController = {
        decide: async () => GATE,
        check: async (input) => byDigest[input.imageDigest] ?? PASS,
      };
      return deps(controller, { resolveImage: tags(OTHER) }).value;
    };
    const fail = { outcome: "fail", id: "check_2", retryable: false } as const;
    const noAnswer = { outcome: "unavailable", id: "check_3", retryable: true } as const;
    expect(await gateDeployment(machineDeployment, DIGEST, verdicts({ [OTHER]: fail }))).toEqual(
      REFUSED
    );
    expect(
      await gateDeployment(machineDeployment, DIGEST, verdicts({ [OTHER]: noAnswer }))
    ).toEqual(TRY_AGAIN);
    expect(
      await gateDeployment(
        machineDeployment,
        DIGEST,
        verdicts({ [DIGEST]: noAnswer, [OTHER]: fail })
      )
    ).toEqual(REFUSED);

    // Counted under the refusing machine image's reason, not the passing deployment image's.
    const blocked = deps(
      {
        reasons: ["test_blocked"],
        decide: async () => GATE,
        check: async (input) =>
          input.imageDigest === OTHER ? { ...fail, reason: "test_blocked" } : PASS,
      },
      { resolveImage: tags(OTHER) }
    );
    expect(await gateDeployment(machineDeployment, DIGEST, blocked.value)).toEqual(REFUSED);
    expect(await decisions(blocked.metrics, { outcome: "fail", reason: "test_blocked" })).toBe(1);
  });

  it("does nothing off Cloud, and records a missing plugin", async () => {
    // Catches: self-hosted deploys depending on a plugin they don't have.
    const p = plugin();
    const offCloud = deps(p.controller, { canRun: () => false });
    expect(await gateDeployment(deployment, DIGEST, offCloud.value)).toEqual({
      kind: "proceed",
      checked: false,
    });
    expect(p.decided()).toBe(0);

    const missing = deps(null);
    expect(await gateDeployment(deployment, DIGEST, missing.value)).toEqual({
      kind: "proceed",
      checked: false,
    });
    expect(
      metricSum(await latestMetrics(missing.metrics), "deployment_checks.plugin_missing_total")
    ).toBe(1);
  });
});

describe("gateDeployment digest check", () => {
  // The plans outside the gate: a sampled deploy, and one the check after the deploy skips.
  const OUTSIDE_GATE = [
    { plan: "shadow", selectedBy: "sampled" },
    { plan: "skip", selectedBy: "not_sampled" },
  ] as const;
  const sampled = (
    digestCheck?: string,
    base: (typeof OUTSIDE_GATE)[number] = OUTSIDE_GATE[0]
  ): DeploymentCheckDecision => ({ ...base, digestCheck }) as DeploymentCheckDecision;

  // Every way the tag lookup can fail: no image, a registry it can't ask, an error, a hang.
  const LOOKUP_FAILURES = [
    { kind: "missing" } as const,
    { kind: "unknown" } as const,
    new Error("ECR is down"),
    "hang" as const,
  ];

  /** A gate whose tag lookup answers `resolved` (or hangs, or throws), counting lookups. */
  function digestDeps(
    decision: DeploymentCheckDecision,
    resolved: ResolvedImage | "hang" | Error = { kind: "found", digest: DIGEST, mediaType: OCI }
  ) {
    const p = plugin(decision);
    const inputs: Parameters<NonNullable<DeploymentGateDependencies["resolveImage"]>>[0][] = [];
    const d = deps(p.controller, {
      resolveImage: async (input) => {
        inputs.push(input);
        if (resolved === "hang") return new Promise<ResolvedImage>(() => {});
        if (resolved instanceof Error) throw resolved;
        return resolved;
      },
      digestLookupTimeoutMs: 20,
    });
    return { ...d, p, inputs: () => inputs, lookups: () => inputs.length };
  }

  async function digestChecks(
    metrics: ReturnType<typeof createInMemoryMetrics>,
    attributes: Record<string, string>
  ) {
    return metricSum(
      await latestMetrics(metrics),
      "deployment_checks.digest_checks_total",
      attributes
    );
  }

  async function digestLookups(
    metrics: ReturnType<typeof createInMemoryMetrics>,
    attributes: Record<string, string>
  ) {
    return histogramCount(
      await latestMetrics(metrics),
      "deployment_checks.digest_lookup_ms",
      attributes
    );
  }

  it("looks nothing up while the digest check is off, or set to a value it doesn't know", async () => {
    // Catches: a lookup slowing every finalize, or an unknown mode acting as enforce.
    for (const digestCheck of [undefined, "off", "gate"]) {
      const d = digestDeps(sampled(digestCheck));
      expect(await gateDeployment(deployment, OTHER, d.value)).toEqual({
        kind: "proceed",
        checked: false,
      });
      expect(d.lookups()).toBe(0);
    }
  });

  it("looks up the deployment's own tag, as a v4 deploy only when it is managed", async () => {
    // Catches: the lookup asking about another image than the one finalize pins, or the wrong
    // registry for the deploy's version.
    for (const type of ["MANAGED", "V1"] as const) {
      const d = digestDeps(sampled("shadow"));
      await gateDeployment({ ...deployment, type }, DIGEST, d.value);
      expect(d.inputs()).toEqual([
        { imageReference: deployment.imageReference, isV4Deployment: type === "MANAGED" },
      ]);
    }
  });

  it("in shadow, records whether the reported digest matches the tag and changes nothing", async () => {
    // Catches: shadow refusing a deploy, storing the tag's digest, or counting under another
    // result, on a sampled deploy or one the check after the deploy skips.
    for (const base of OUTSIDE_GATE) {
      for (const [reported, result] of [
        [DIGEST, "match"],
        [` ${DIGEST}\n`, "match"],
        [OTHER, "mismatch"],
        [undefined, "no_reported_digest"],
        ["not-a-digest", "no_reported_digest"],
      ] as const) {
        const d = digestDeps(sampled("shadow", base));
        expect(await gateDeployment(deployment, reported, d.value)).toEqual({
          kind: "proceed",
          checked: false,
        });
        expect(await digestChecks(d.metrics, { mode: "shadow", result })).toBe(1);
        // Catches: finalize waiting on a lookup nobody can see the cost of.
        expect(await digestLookups(d.metrics, { mode: "shadow", result })).toBe(1);
        expect(d.p.checks).toHaveLength(0);
      }
    }
  });

  it("in enforce, refuses a mismatch with the generic message and stores the tag's digest otherwise", async () => {
    // Catches: a mismatched image going live (padded or not, sampled or skipped), a message that
    // says why, the client's digest kept when it reported none, or the refusal counted as a gate
    // decision.
    const mismatched = { mode: "enforce", result: "mismatch" };
    for (const base of OUTSIDE_GATE) {
      for (const reported of [OTHER, ` ${OTHER} `]) {
        const mismatch = digestDeps(sampled("enforce", base));
        expect(await gateDeployment(deployment, reported, mismatch.value)).toEqual(REFUSED);
        expect(await digestChecks(mismatch.metrics, mismatched)).toBe(1);
        expect(await decisions(mismatch.metrics)).toBe(0);
        expect(mismatch.extended).toEqual([]);
      }

      for (const reported of [DIGEST, undefined, "not-a-digest"]) {
        const d = digestDeps(sampled("enforce", base));
        expect(await gateDeployment(deployment, reported, d.value)).toEqual({
          kind: "proceed",
          checked: false,
          imageDigest: DIGEST,
        });
        // Catches: an enforced deploy counted under another result.
        const result = reported === DIGEST ? "match" : "no_reported_digest";
        expect(await digestChecks(d.metrics, { mode: "enforce", result })).toBe(1);
        expect(d.p.checks).toHaveLength(0);
      }
    }
  });

  it("goes on with the reported digest in shadow when the tag can't be looked up, and counts it", async () => {
    // Catches: a registry problem refusing deploys in shadow, or a slow lookup holding finalize up.
    for (const resolved of LOOKUP_FAILURES) {
      const d = digestDeps(sampled("shadow"), resolved);
      expect(await gateDeployment(deployment, OTHER, d.value)).toEqual({
        kind: "proceed",
        checked: false,
      });
      expect(await digestChecks(d.metrics, { mode: "shadow", result: "lookup_failed" })).toBe(1);
      // A failed or timed-out lookup is the slow case: its wait is recorded too.
      expect(await digestLookups(d.metrics, { mode: "shadow", result: "lookup_failed" })).toBe(1);
    }
  });

  it("in enforce, asks for another deploy when the tag can't be looked up, and counts it", async () => {
    // Catches: an image whose tag can't be confirmed going live in enforce, a refusal that doesn't
    // say to deploy again, or a slow lookup holding finalize up.
    const failed = { mode: "enforce", result: "lookup_failed" };
    for (const base of OUTSIDE_GATE) {
      for (const resolved of LOOKUP_FAILURES) {
        const d = digestDeps(sampled("enforce", base), resolved);
        expect(await gateDeployment(deployment, OTHER, d.value)).toEqual(TRY_AGAIN);
        expect(await digestChecks(d.metrics, failed)).toBe(1);
        expect(await decisions(d.metrics)).toBe(0);
        expect(d.p.checks).toHaveLength(0);
      }
    }
  });

  it("counts a deployment without an image reference, without looking anything up", async () => {
    // Catches: a lookup of a null reference, or a digest given to store without a reference.
    const d = digestDeps(sampled("enforce"));
    const imageless = { ...deployment, imageReference: null };
    expect(await gateDeployment(imageless, DIGEST, d.value)).toEqual({
      kind: "proceed",
      checked: false,
    });
    expect(d.lookups()).toBe(0);
    const noImage = { mode: "enforce", result: "no_image_reference" };
    expect(await digestChecks(d.metrics, noImage)).toBe(1);
    expect(await digestLookups(d.metrics, {})).toBe(0);
  });

  it("lets a deploy whose tag can never be looked up go on unchecked in both modes", async () => {
    // Catches: enforce refusing every deploy from a registry it can't ask, with a "deploy again"
    // that can never work, or those deploys counted as failed lookups.
    for (const mode of ["shadow", "enforce"] as const) {
      const d = digestDeps(sampled(mode), { kind: "unknown", unsupported: true });
      expect(await gateDeployment(deployment, OTHER, d.value)).toEqual({
        kind: "proceed",
        checked: false,
      });
      expect(await digestChecks(d.metrics, { mode, result: "not_checkable" })).toBe(1);
      expect(await digestChecks(d.metrics, { mode, result: "lookup_failed" })).toBe(0);
    }
  });

  it("leaves a gated deploy to the gate", async () => {
    // Catches: the digest check running on top of the gate, or replacing its answer.
    const d = digestDeps({ ...GATE, digestCheck: "enforce" });
    expect(await gateDeployment(deployment, DIGEST, d.value)).toEqual(CHECKED);
    expect(await digestChecks(d.metrics, {})).toBe(0);
  });
});

describe("withResolvedDigest", () => {
  it("puts the gate's or the digest check's digest in the request, and keeps it otherwise", () => {
    // Catches: the v2 finalize storing the client's digest when the digest check enforced the
    // tag's, or changing the request of a deploy nothing resolved.
    const body = { imageDigest: OTHER, skipPromotion: true };
    const resolved = { ...body, imageDigest: DIGEST };
    const enforced: DeploymentGateResult = { kind: "proceed", checked: false, imageDigest: DIGEST };
    expect(withResolvedDigest(body, CHECKED as DeploymentGateResult)).toEqual(resolved);
    expect(withResolvedDigest(body, enforced)).toEqual(resolved);
    expect(withResolvedDigest(body, { kind: "proceed", checked: false })).toBe(body);
    expect(withResolvedDigest(body, REFUSED as DeploymentGateResult)).toBe(body);
  });
});

describe("gateDeployment with a wait", () => {
  /** An answer the test gives, or a check that throws, when it chooses. */
  function held() {
    let give!: (answer: DeploymentCheckResult) => void;
    let fail!: (error: Error) => void;
    const answer = new Promise<DeploymentCheckResult>((resolve, reject) => {
      give = resolve;
      fail = reject;
    });
    return { answer: () => answer, give, fail };
  }
  /** An answer given at once. */
  const now = (answer: DeploymentCheckResult) => async () => answer;
  /** Lets every callback already queued run, so an answer given after the deploy went live lands. */
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

  /** A plugin whose checks answer per image digest, each when its answer function resolves. */
  function slowPlugin(
    decision: DeploymentCheckDecision,
    answers: Record<string, () => Promise<DeploymentCheckResult>>
  ) {
    const controller: DeploymentChecksController = {
      reasons: ["test_busy", "test_blocked"],
      async decide() {
        return decision;
      },
      async check(input) {
        return answers[input.imageDigest]!();
      },
    };
    return { controller };
  }
  // Waits this short only with a range that allows them; finalize's own starts at 30 s.
  const SHORT_WAITS = { failOpenAfterMsRange: { min: 1, max: 600_000 } };
  const WAITS: DeploymentCheckDecision = {
    plan: "gate",
    selectedBy: "paid_org",
    failOpenAfterMs: 20,
  };
  const FAILED: DeploymentCheckResult = {
    outcome: "fail",
    id: "check_1",
    retryable: false,
    reason: "test_blocked",
  };
  const BUSY: DeploymentCheckResult = {
    outcome: "unavailable",
    id: "check_1",
    retryable: true,
    reason: "test_busy",
  };
  const WENT_LIVE = {
    kind: "proceed",
    checked: false,
    imageDigest: DIGEST,
    wentLive: true,
    machineImageReferences: [],
  };

  it("lets the deploy go live, pinned to the tag's image, when the check outlasts the wait", async () => {
    // Catches: a slow check holding or refusing a deploy the plugin gave a wait, the deploy not
    // pinned to the image the tag pointed to (no digest reported here), or it counted as checked
    // or not marked, so the check after the deploy isn't queued as gated.
    const answer = held();
    const d = deps(slowPlugin(WAITS, { [DIGEST]: answer.answer }).controller, SHORT_WAITS);
    expect(await gateDeployment(deployment, undefined, d.value)).toEqual(WENT_LIVE);
    expect(
      await decisions(d.metrics, {
        mode: "gate",
        selected_by: "paid_org",
        outcome: "went_live",
        stage: "finalize",
        reason: "gate_wait",
      })
    ).toBe(1);
    answer.give(PASS);
  });

  it("still refuses a deploy with an image that failed within the wait, even if another hasn't answered", async () => {
    // Catches: a slow image letting a deploy go live although another of its images already failed.
    const machineTag = `${deployment.imageReference}.gpu`;
    const machineDeployment = {
      ...deployment,
      machineImages: [{ machineId: "gpu", imageReference: `${machineTag}@${OTHER}` }],
    };
    const slow = held();
    const d = deps(slowPlugin(WAITS, { [DIGEST]: slow.answer, [OTHER]: now(FAILED) }).controller, {
      ...SHORT_WAITS,
      resolveImage: async ({ imageReference }) => ({
        kind: "found",
        digest: imageReference === machineTag ? OTHER : DIGEST,
        mediaType: OCI,
      }),
    });
    expect(await gateDeployment(machineDeployment, DIGEST, d.value)).toEqual(REFUSED);
    // A late failure of the slow image: the deploy was refused, so it isn't one that is live.
    slow.give(FAILED);
    await settle();
    expect(await decisions(d.metrics, { outcome: "fail", stage: "finalize" })).toBe(1);
    expect(await decisions(d.metrics, { outcome: "went_live" })).toBe(0);
    expect(await decisions(d.metrics, { outcome: "late_fail" })).toBe(0);
  });

  it("refuses a deploy whose images answer no answer or a failure within the wait, as without one", async () => {
    // Catches: a no answer that came within the wait (a rejected request, an image that can't be
    // read, a check that can't finish) letting the deploy go live at once, which an image built
    // to make the check fail fast would use; or a failed image let through.
    // A long wait, so the answers below come well within it.
    const longWait: DeploymentCheckDecision = { ...WAITS, failOpenAfterMs: 60_000 };
    for (const answer of [BUSY, { ...BUSY, retryable: false }]) {
      const d = deps(slowPlugin(longWait, { [DIGEST]: now(answer) }).controller, SHORT_WAITS);
      expect(await gateDeployment(deployment, DIGEST, d.value)).toEqual(
        answer.retryable ? TRY_AGAIN : expect.objectContaining({ kind: "refuse" })
      );
      expect(await decisions(d.metrics, { outcome: "went_live" })).toBe(0);
      expect(await decisions(d.metrics, { outcome: "unavailable", stage: "finalize" })).toBe(1);
    }

    const failed = deps(slowPlugin(longWait, { [DIGEST]: now(FAILED) }).controller, SHORT_WAITS);
    expect(await gateDeployment(deployment, DIGEST, failed.value)).toEqual(REFUSED);
    expect(await decisions(failed.metrics, { outcome: "went_live" })).toBe(0);
  });

  it("counts a failed answer after the deploy went live on its own, never as a refusal", async () => {
    // Catches: a deploy that is already running counted as refused, a failed check on a live
    // deploy left uncounted, or a late pass counted as checked.
    const late = held();
    const d = deps(slowPlugin(WAITS, { [DIGEST]: late.answer }).controller, SHORT_WAITS);
    expect(await gateDeployment(deployment, DIGEST, d.value)).toEqual(WENT_LIVE);
    late.give(FAILED);
    await settle();
    expect(await decisions(d.metrics, { outcome: "fail" })).toBe(0);
    expect(await decisions(d.metrics, { outcome: "went_live" })).toBe(1);
    expect(
      await decisions(d.metrics, {
        mode: "gate",
        selected_by: "paid_org",
        outcome: "late_fail",
        stage: "finalize",
        reason: "test_blocked",
      })
    ).toBe(1);

    const latePass = held();
    const p = deps(slowPlugin(WAITS, { [DIGEST]: latePass.answer }).controller, SHORT_WAITS);
    expect(await gateDeployment(deployment, DIGEST, p.value)).toEqual(WENT_LIVE);
    latePass.give(PASS);
    await settle();
    expect(await decisions(p.metrics, { outcome: "pass" })).toBe(0);
    expect(await decisions(p.metrics, { outcome: "late_fail" })).toBe(0);
  });

  it("refuses when one image has no answer and another failed, and checks a deploy whose images all pass in time", async () => {
    // Catches: a failed machine image hidden by the main image's no answer (some instead of every),
    // or a deploy whose images all passed within the wait going live unchecked.
    const machineTag = `${deployment.imageReference}.gpu`;
    const machineDeployment = {
      ...deployment,
      machineImages: [{ machineId: "gpu", imageReference: `${machineTag}@${OTHER}` }],
    };
    const longWait: DeploymentCheckDecision = { ...WAITS, failOpenAfterMs: 60_000 };
    const mixed = deps(
      slowPlugin(longWait, { [DIGEST]: now(BUSY), [OTHER]: now(FAILED) }).controller,
      {
        ...SHORT_WAITS,
        resolveImage: async ({ imageReference }) => ({
          kind: "found",
          digest: imageReference === machineTag ? OTHER : DIGEST,
          mediaType: OCI,
        }),
      }
    );
    expect(await gateDeployment(machineDeployment, DIGEST, mixed.value)).toEqual(REFUSED);
    expect(await decisions(mixed.metrics, { outcome: "fail", stage: "finalize" })).toBe(1);
    expect(await decisions(mixed.metrics, { outcome: "went_live" })).toBe(0);

    const passing = deps(slowPlugin(longWait, { [DIGEST]: now(PASS) }).controller, SHORT_WAITS);
    expect(await gateDeployment(deployment, DIGEST, passing.value)).toEqual(CHECKED);
    expect(await decisions(passing.metrics, { outcome: "pass", stage: "finalize" })).toBe(1);
    expect(await decisions(passing.metrics, { outcome: "went_live" })).toBe(0);
  });

  it("refuses at the end of the wait when an image had no answer in time, even while another is still checking", async () => {
    // Catches: a no answer that came within the wait ignored because another image is slow, which
    // would let an image the check can't read go live behind a slow one.
    const machineTag = `${deployment.imageReference}.gpu`;
    const machineDeployment = {
      ...deployment,
      machineImages: [{ machineId: "gpu", imageReference: `${machineTag}@${OTHER}` }],
    };
    const slow = held();
    const d = deps(slowPlugin(WAITS, { [DIGEST]: slow.answer, [OTHER]: now(BUSY) }).controller, {
      ...SHORT_WAITS,
      resolveImage: async ({ imageReference }) => ({
        kind: "found",
        digest: imageReference === machineTag ? OTHER : DIGEST,
        mediaType: OCI,
      }),
    });
    expect(await gateDeployment(machineDeployment, DIGEST, d.value)).toEqual(TRY_AGAIN);
    expect(await decisions(d.metrics, { outcome: "went_live" })).toBe(0);
    expect(await decisions(d.metrics, { outcome: "unavailable", stage: "finalize" })).toBe(1);
    slow.give(FAILED);
    await settle();
    expect(await decisions(d.metrics, { outcome: "late_fail" })).toBe(0);
  });

  it("refuses when an image's check throws within the wait, even while another is still checking", async () => {
    // Catches: an error in one image's check ending the wait at once and letting the deploy go live
    // unchecked, instead of refusing as it does without a wait.
    const machineTag = `${deployment.imageReference}.gpu`;
    const machineDeployment = {
      ...deployment,
      machineImages: [{ machineId: "gpu", imageReference: `${machineTag}@${OTHER}` }],
    };
    const longWait: DeploymentCheckDecision = { ...WAITS, failOpenAfterMs: 60_000 };
    const slow = held();
    const d = deps(
      slowPlugin(longWait, {
        [DIGEST]: async () => {
          throw new Error("check failed");
        },
        [OTHER]: slow.answer,
      }).controller,
      {
        ...SHORT_WAITS,
        resolveImage: async ({ imageReference }) => ({
          kind: "found",
          digest: imageReference === machineTag ? OTHER : DIGEST,
          mediaType: OCI,
        }),
      }
    );
    expect(await gateDeployment(machineDeployment, DIGEST, d.value)).toEqual(TRY_AGAIN);
    expect(await decisions(d.metrics, { outcome: "went_live" })).toBe(0);
    slow.give(PASS);
    await settle();
  });

  it("doesn't go live before the wait ends", async () => {
    // Catches: the wait ending early (a unit slip, a constant timer), which would let every gated
    // deploy of a trusted org go live without waiting for its check.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const failOpenAfterMs = 30_000;
      const answer = held();
      let gate: DeploymentGateResult | undefined;
      const result = gateDeployment(
        deployment,
        DIGEST,
        deps(slowPlugin({ ...WAITS, failOpenAfterMs }, { [DIGEST]: answer.answer }).controller)
          .value
      ).then((outcome) => (gate = outcome));
      await vi.advanceTimersByTimeAsync(failOpenAfterMs - 1);
      expect(gate).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(await result).toEqual(WENT_LIVE);
      answer.give(PASS);
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts only a failed answer after the deploy went live as a late failure", async () => {
    // Catches: a late no answer or flag counted as a live deploy that failed its check, which pages
    // on-call each time a busy checker answers after the wait, the case the wait exists for.
    for (const late of [
      BUSY,
      { ...BUSY, retryable: false },
      { outcome: "flagged", id: "check_1", retryable: false, reason: "test_busy" },
    ] as DeploymentCheckResult[]) {
      const answer = held();
      const d = deps(slowPlugin(WAITS, { [DIGEST]: answer.answer }).controller, SHORT_WAITS);
      expect(await gateDeployment(deployment, DIGEST, d.value)).toEqual(WENT_LIVE);
      answer.give(late);
      await settle();
      expect(await decisions(d.metrics, { outcome: "late_fail" }), late.outcome).toBe(0);
    }
  });

  it("takes waits from 30 s to 240 s with finalize's own range", async () => {
    // Catches: finalize's range off by a unit or at its edges, so the 30 to 240 s the settings
    // allow are ignored (the wait silently off) or a value outside them used. Fake timers, so no
    // wait runs for real.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      for (const [failOpenAfterMs, goesLive] of [
        [30_000, true],
        [240_000, true],
        [29_999, false],
        [240_001, false],
      ] as const) {
        const answer = held();
        const result = gateDeployment(
          deployment,
          DIGEST,
          deps(slowPlugin({ ...WAITS, failOpenAfterMs }, { [DIGEST]: answer.answer }).controller)
            .value
        );
        await vi.advanceTimersByTimeAsync(failOpenAfterMs);
        answer.give(PASS);
        expect(await result, String(failOpenAfterMs)).toEqual(goesLive ? WENT_LIVE : CHECKED);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts a machine image's late failure on its own, whatever the other images answer", async () => {
    // Catches: a late machine failure held back until every image answers, lost when another
    // image's check errors, counted under another image's reason, or counted once per image.
    const THIRD = `sha256:${"d".repeat(64)}`;
    const gpuTag = `${deployment.imageReference}.gpu`;
    const cpuTag = `${deployment.imageReference}.cpu`;
    const machineDeployment = {
      ...deployment,
      machineImages: [
        { machineId: "gpu", imageReference: `${gpuTag}@${OTHER}` },
        { machineId: "cpu", imageReference: `${cpuTag}@${THIRD}` },
      ],
    };
    const resolveImage: DeploymentGateDependencies["resolveImage"] = async ({
      imageReference,
    }) => ({
      kind: "found",
      digest: imageReference === gpuTag ? OTHER : imageReference === cpuTag ? THIRD : DIGEST,
      mediaType: OCI,
    });
    for (const cpu of ["never answers", "throws", "also fails"] as const) {
      const gpuAnswer = held();
      const cpuAnswer = held();
      const d = deps(
        slowPlugin(WAITS, {
          [DIGEST]: now(PASS),
          [OTHER]: gpuAnswer.answer,
          [THIRD]: cpuAnswer.answer,
        }).controller,
        { ...SHORT_WAITS, resolveImage }
      );
      expect(await gateDeployment(machineDeployment, DIGEST, d.value), cpu).toEqual({
        ...WENT_LIVE,
        machineImageReferences: [`${gpuTag}@${OTHER}`, `${cpuTag}@${THIRD}`],
      });
      if (cpu === "throws") cpuAnswer.fail(new Error("check failed"));
      gpuAnswer.give(FAILED);
      if (cpu === "also fails") cpuAnswer.give({ ...FAILED, reason: "test_busy" });
      await settle();
      expect(
        await decisions(d.metrics, { outcome: "late_fail", reason: "test_blocked" }),
        cpu
      ).toBe(1);
      expect(await decisions(d.metrics, { outcome: "late_fail" }), cpu).toBe(1);
    }
  });

  it("waits for the answer when the decision has no wait it can use", async () => {
    // Catches: a missing, broken or out-of-range wait letting gated deploys go live unchecked,
    // including one under finalize's own 30 s minimum (a plugin sending seconds as ms) or over the
    // range's maximum.
    const decisionWith = (failOpenAfterMs: number | undefined): DeploymentCheckDecision =>
      failOpenAfterMs === undefined
        ? { plan: "gate", selectedBy: "paid_org" }
        : { plan: "gate", selectedBy: "paid_org", failOpenAfterMs };
    // The answer comes after a 20 ms wait would have ended.
    const afterTheWait = async () => {
      await sleep(60);
      return PASS;
    };
    for (const failOpenAfterMs of [undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, 20]) {
      const p = slowPlugin(decisionWith(failOpenAfterMs), { [DIGEST]: afterTheWait });
      expect(await gateDeployment(deployment, DIGEST, deps(p.controller).value)).toEqual(CHECKED);
    }
    const p = slowPlugin(decisionWith(20), { [DIGEST]: afterTheWait });
    expect(
      await gateDeployment(
        deployment,
        DIGEST,
        deps(p.controller, { failOpenAfterMsRange: { min: 1, max: 10 } }).value
      )
    ).toEqual(CHECKED);
  });

  it("says the wait in force on every result line of a decision with one", async () => {
    // Catches: a wait that only shows once a deploy goes live, so a wait set in the settings can't
    // be seen on gated deploys that answer in time; a went-live line that loses it; or one the gate
    // doesn't use (out of range) logged as if it applied.
    const resultLines: Record<string, unknown>[] = [];
    const previousOnLog = Logger.onLog;
    Logger.onLog = (log) => {
      if (log.message === "deploymentChecks.result") resultLines.push(log);
    };
    const resultLine = () => resultLines[0];
    const gate = async (
      decision: DeploymentCheckDecision,
      answer: DeploymentCheckResult,
      overrides: Partial<DeploymentGateDependencies> = SHORT_WAITS
    ) => {
      resultLines.length = 0;
      const p = slowPlugin(decision, { [DIGEST]: now(answer) });
      const result = await gateDeployment(deployment, DIGEST, deps(p.controller, overrides).value);
      return { result, line: resultLine() };
    };
    try {
      const passed = await gate(WAITS, PASS);
      expect(passed.result).toEqual(CHECKED);
      expect(passed.line).toMatchObject({ outcome: "pass", failOpenAfterMs: 20 });

      const failed = await gate(WAITS, FAILED);
      expect(failed.result).toEqual(REFUSED);
      expect(failed.line).toMatchObject({ outcome: "fail", failOpenAfterMs: 20 });

      resultLines.length = 0;
      const slow = held();
      const live = slowPlugin(WAITS, { [DIGEST]: slow.answer });
      expect(
        await gateDeployment(deployment, DIGEST, deps(live.controller, SHORT_WAITS).value)
      ).toEqual(WENT_LIVE);
      expect(resultLine()).toMatchObject({ outcome: "went_live", failOpenAfterMs: 20 });
      slow.give(PASS);
      await settle();

      const noWait = await gate({ plan: "gate", selectedBy: "paid_org" }, PASS);
      expect(noWait.line).toMatchObject({ outcome: "pass" });
      expect(noWait.line).not.toHaveProperty("failOpenAfterMs");

      // Under finalize's own 30 s minimum: the gate waits for the answer, so the line has no wait.
      const unused = await gate(WAITS, PASS, {});
      expect(unused.line).toMatchObject({ outcome: "pass" });
      expect(unused.line).not.toHaveProperty("failOpenAfterMs");
    } finally {
      Logger.onLog = previousOnLog;
    }
  });
});
