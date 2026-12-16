import { RepositoryNotFoundException } from "@aws-sdk/client-ecr";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import {
  createBatchGetImageSender,
  ecrImageExists,
  inspectManifest,
  interpretBatchGetImageResponse,
  parseEcrImageReference,
  resolveEcrImageDigest,
  treeHasUnpullableLayer,
} from "~/v3/services/verifyDeploymentImage.server";
import { type RegistryConfig } from "~/v3/registryConfig.server";
import { BASE, READ_ROLE_KEY, startAws } from "./utils/fakeAws";

const ECR_HOST = "123456789012.dkr.ecr.us-east-1.amazonaws.com";
const ecrConfig: RegistryConfig = { host: ECR_HOST, namespace: "deployments-test" };

const DIGEST_A = `sha256:${"a".repeat(64)}`;
const DIGEST_B = `sha256:${"b".repeat(64)}`;
const ZSTD_DOCKER = "application/vnd.docker.image.rootfs.diff.tar.zstd";

const imageManifest = (layerMediaTypes: string[]) =>
  JSON.stringify({
    schemaVersion: 2,
    mediaType: "application/vnd.docker.distribution.manifest.v2+json",
    layers: layerMediaTypes.map((mediaType) => ({ mediaType, digest: DIGEST_A })),
  });

const indexManifest = (childDigests: string[]) =>
  JSON.stringify({
    schemaVersion: 2,
    mediaType: "application/vnd.oci.image.index.v1+json",
    manifests: childDigests.map((digest) => ({
      digest,
      mediaType: "application/vnd.oci.image.manifest.v1+json",
    })),
  });

describe("parseEcrImageReference", () => {
  it("splits repository and tag for a ref under the configured host", () => {
    const ref = `${ECR_HOST}/deployments-test/proj_abc:20240101.1.prod.a1b2c3d4`;
    expect(parseEcrImageReference(ref, ECR_HOST)).toEqual({
      repositoryName: "deployments-test/proj_abc",
      tag: "20240101.1.prod.a1b2c3d4",
    });
  });

  it("drops a trailing @sha256 digest", () => {
    const ref = `${ECR_HOST}/deployments-test/proj_abc:v1.prod.a1b2c3d4@sha256:${"a".repeat(64)}`;
    expect(parseEcrImageReference(ref, ECR_HOST)).toEqual({
      repositoryName: "deployments-test/proj_abc",
      tag: "v1.prod.a1b2c3d4",
    });
  });

  it("returns null when the ref is not under the configured host (trust boundary)", () => {
    const ref = "evil.example.com/whatever/proj_abc:v1";
    expect(parseEcrImageReference(ref, ECR_HOST)).toBeNull();
  });

  it("returns null when there is no tag", () => {
    expect(parseEcrImageReference(`${ECR_HOST}/deployments-test/proj_abc`, ECR_HOST)).toBeNull();
  });

  it("returns null when the tag segment contains a slash", () => {
    // a stray colon earlier in the path must not be treated as the tag separator
    expect(parseEcrImageReference(`${ECR_HOST}/ns:weird/proj_abc`, ECR_HOST)).toBeNull();
  });
});

describe("interpretBatchGetImageResponse", () => {
  it("returns found when an image is present", () => {
    expect(interpretBatchGetImageResponse({ images: [{}] } as any)).toBe("found");
  });

  it("returns missing on an ImageNotFound failure", () => {
    expect(
      interpretBatchGetImageResponse({ failures: [{ failureCode: "ImageNotFound" }] } as any)
    ).toBe("missing");
  });

  it("returns unknown when there is neither an image nor a not-found failure", () => {
    expect(interpretBatchGetImageResponse({ failures: [{ failureCode: "Other" }] } as any)).toBe(
      "unknown"
    );
    expect(interpretBatchGetImageResponse({} as any)).toBe("unknown");
  });
});

describe("inspectManifest", () => {
  it("flags an unpullable zstd layer in an image manifest", () => {
    const result = inspectManifest(
      imageManifest(["application/vnd.docker.image.rootfs.diff.tar.gzip", ZSTD_DOCKER])
    );
    expect(result.hasUnpullableLayer).toBe(true);
    expect(result.childDigests).toEqual([]);
  });

  it("passes OCI zstd and gzip layers (runtime-supported media types)", () => {
    const result = inspectManifest(
      imageManifest([
        "application/vnd.oci.image.layer.v1.tar+gzip",
        "application/vnd.oci.image.layer.v1.tar+zstd",
      ])
    );
    expect(result.hasUnpullableLayer).toBe(false);
  });

  it("returns child digests for an index and does not flag it directly", () => {
    const result = inspectManifest(indexManifest([DIGEST_A, DIGEST_B]));
    expect(result.hasUnpullableLayer).toBe(false);
    expect(result.childDigests).toEqual([DIGEST_A, DIGEST_B]);
  });

  it("fails open (empty) when the manifest is absent or unparseable", () => {
    expect(inspectManifest(undefined)).toEqual({ hasUnpullableLayer: false, childDigests: [] });
    expect(inspectManifest("not json")).toEqual({ hasUnpullableLayer: false, childDigests: [] });
  });
});

describe("treeHasUnpullableLayer", () => {
  const neverFetch = async () => undefined;

  it("detects an unpullable layer in a flat image manifest", async () => {
    expect(await treeHasUnpullableLayer(imageManifest([ZSTD_DOCKER]), neverFetch)).toBe(true);
  });

  it("follows an index and detects an unpullable layer in a child", async () => {
    const children: Record<string, string> = {
      [DIGEST_A]: imageManifest(["application/vnd.oci.image.layer.v1.tar+gzip"]),
      [DIGEST_B]: imageManifest([ZSTD_DOCKER]),
    };
    const result = await treeHasUnpullableLayer(
      indexManifest([DIGEST_A, DIGEST_B]),
      async (digest) => children[digest]
    );
    expect(result).toBe(true);
  });

  it("returns false for an index whose children are all conformant", async () => {
    const children: Record<string, string> = {
      [DIGEST_A]: imageManifest(["application/vnd.oci.image.layer.v1.tar+zstd"]),
      [DIGEST_B]: imageManifest(["application/vnd.docker.image.rootfs.diff.tar.gzip"]),
    };
    const result = await treeHasUnpullableLayer(
      indexManifest([DIGEST_A, DIGEST_B]),
      async (digest) => children[digest]
    );
    expect(result).toBe(false);
  });

  it("fails open when a child manifest can't be fetched", async () => {
    expect(await treeHasUnpullableLayer(indexManifest([DIGEST_A]), neverFetch)).toBe(false);
  });
});

describe("ecrImageExists", () => {
  it("returns unknown for a non-ECR registry without calling the registry", async () => {
    let called = false;
    const result = await ecrImageExists(
      {
        imageReference: "registry.digitalocean.com/trigger-deployments/proj_abc:v1",
        registryConfig: { host: "registry.digitalocean.com", namespace: "trigger-deployments" },
      },
      async () => {
        called = true;
        return {} as any;
      }
    );
    expect(result).toBe("unknown");
    expect(called).toBe(false);
  });

  it("returns unknown for an unparseable ECR ref without calling the registry", async () => {
    let called = false;
    const result = await ecrImageExists(
      {
        imageReference: `${ECR_HOST}/deployments-test/proj_abc`,
        registryConfig: ecrConfig,
      },
      async () => {
        called = true;
        return {} as any;
      }
    );
    expect(result).toBe("unknown");
    expect(called).toBe(false);
  });

  it("returns found when the image exists", async () => {
    const result = await ecrImageExists(
      {
        imageReference: `${ECR_HOST}/deployments-test/proj_abc:v1.prod.a1b2c3d4`,
        registryConfig: ecrConfig,
      },
      async () => ({ images: [{}] }) as any
    );
    expect(result).toBe("found");
  });

  it("returns missing when the registry reports ImageNotFound", async () => {
    const result = await ecrImageExists(
      {
        imageReference: `${ECR_HOST}/deployments-test/proj_abc:v1.prod.a1b2c3d4`,
        registryConfig: ecrConfig,
      },
      async () => ({ failures: [{ failureCode: "ImageNotFound" }] }) as any
    );
    expect(result).toBe("missing");
  });

  it("returns unknown when the registry call throws an ambiguous error", async () => {
    const result = await ecrImageExists(
      {
        imageReference: `${ECR_HOST}/deployments-test/proj_abc:v1.prod.a1b2c3d4`,
        registryConfig: ecrConfig,
      },
      async () => {
        throw new Error("AccessDenied");
      }
    );
    expect(result).toBe("unknown");
  });

  it("returns missing when the repository does not exist", async () => {
    const result = await ecrImageExists(
      {
        imageReference: `${ECR_HOST}/deployments-test/proj_abc:v1.prod.a1b2c3d4`,
        registryConfig: ecrConfig,
      },
      async () => {
        throw new RepositoryNotFoundException({ message: "not found", $metadata: {} });
      }
    );
    expect(result).toBe("missing");
  });

  it("queries by digest when a valid digest is supplied", async () => {
    const digest = `sha256:${"b".repeat(64)}`;
    let seen: any;
    await ecrImageExists(
      {
        imageReference: `${ECR_HOST}/deployments-test/proj_abc:v1.prod.a1b2c3d4`,
        imageDigest: digest,
        registryConfig: ecrConfig,
      },
      async (input) => {
        seen = input;
        return { images: [{}] } as any;
      }
    );
    expect(seen.imageIds).toEqual([{ imageDigest: digest }]);
  });

  it("falls back to the tag when the supplied digest is malformed", async () => {
    let seen: any;
    await ecrImageExists(
      {
        imageReference: `${ECR_HOST}/deployments-test/proj_abc:v1.prod.a1b2c3d4`,
        imageDigest: "not-a-digest",
        registryConfig: ecrConfig,
      },
      async (input) => {
        seen = input;
        return { images: [{}] } as any;
      }
    );
    expect(seen.imageIds).toEqual([{ imageTag: "v1.prod.a1b2c3d4" }]);
  });

  // Resolve a manifest by tag or digest against a fixture map, mimicking BatchGetImage.
  const sendFrom =
    (byRef: Record<string, string>) =>
    async (input: any): Promise<any> => {
      const id = input.imageIds[0];
      const manifest = byRef[id.imageDigest ?? id.imageTag];
      return manifest ? { images: [{ imageManifest: manifest }] } : { images: [{}] };
    };

  it("returns nonconformant for a single-arch image with an unpullable zstd layer", async () => {
    const result = await ecrImageExists(
      {
        imageReference: `${ECR_HOST}/deployments-test/proj_abc:v1.prod.a1b2c3d4`,
        registryConfig: ecrConfig,
      },
      sendFrom({ "v1.prod.a1b2c3d4": imageManifest([ZSTD_DOCKER]) })
    );
    expect(result).toBe("nonconformant");
  });

  it("returns nonconformant when a multi-arch index has an unpullable child", async () => {
    const result = await ecrImageExists(
      {
        imageReference: `${ECR_HOST}/deployments-test/proj_abc:v1.prod.a1b2c3d4`,
        registryConfig: ecrConfig,
      },
      sendFrom({
        "v1.prod.a1b2c3d4": indexManifest([DIGEST_A, DIGEST_B]),
        [DIGEST_A]: imageManifest(["application/vnd.oci.image.layer.v1.tar+gzip"]),
        [DIGEST_B]: imageManifest([ZSTD_DOCKER]),
      })
    );
    expect(result).toBe("nonconformant");
  });

  it("returns found when a multi-arch index's children are all conformant", async () => {
    const result = await ecrImageExists(
      {
        imageReference: `${ECR_HOST}/deployments-test/proj_abc:v1.prod.a1b2c3d4`,
        registryConfig: ecrConfig,
      },
      sendFrom({
        "v1.prod.a1b2c3d4": indexManifest([DIGEST_A, DIGEST_B]),
        [DIGEST_A]: imageManifest(["application/vnd.oci.image.layer.v1.tar+zstd"]),
        [DIGEST_B]: imageManifest(["application/vnd.docker.image.rootfs.diff.tar.gzip"]),
      })
    );
    expect(result).toBe("found");
  });
});

describe("resolveEcrImageDigest", () => {
  const TAGGED = `${ECR_HOST}/deployments-test/proj_abc:v1.prod.a1b2c3d4`;
  const OCI = "application/vnd.oci.image.manifest.v1+json";
  const resolve = (send: Parameters<typeof resolveEcrImageDigest>[1], imageReference = TAGGED) =>
    resolveEcrImageDigest({ imageReference, registryConfig: ecrConfig }, send, { min: 1, max: 1 });
  const found = (image: Record<string, unknown>) => ({ images: [image] }) as any;

  it("returns the digest and manifest type the tag points to, asking by tag", async () => {
    // Catches: a lookup by anything but the tag, or the registry's media type ignored.
    let seen: any;
    const result = await resolve(async (input) => {
      seen = input;
      return found({ imageId: { imageDigest: DIGEST_A }, imageManifestMediaType: OCI });
    });
    expect(result).toEqual({ kind: "found", digest: DIGEST_A, mediaType: OCI });
    expect(seen.imageIds).toEqual([{ imageTag: "v1.prod.a1b2c3d4" }]);
  });

  it("reads the manifest type when the registry gives none, for a plain image manifest only", async () => {
    // Catches: an index manifest passing as a plain image manifest.
    const single = await resolve(async () =>
      found({ imageId: { imageDigest: DIGEST_A }, imageManifest: imageManifest([]) })
    );
    expect(single).toMatchObject({
      kind: "found",
      mediaType: "application/vnd.docker.distribution.manifest.v2+json",
    });

    const claimed = JSON.stringify({ mediaType: OCI, manifests: [{ digest: DIGEST_B }] });
    const index = await resolve(async () =>
      found({ imageId: { imageDigest: DIGEST_A }, imageManifest: claimed })
    );
    expect(index).toEqual({ kind: "found", digest: DIGEST_A, mediaType: undefined });
  });

  it("asks again while a just-pushed tag is missing, then reports it missing", async () => {
    // Catches: a tag read a moment after its push refusing the deploy, or a lookup that never ends.
    let calls = 0;
    const appears = await resolve(async () => {
      calls++;
      return calls < 2
        ? ({ failures: [{ failureCode: "ImageNotFound" }] } as any)
        : found({ imageId: { imageDigest: DIGEST_A }, imageManifestMediaType: OCI });
    });
    expect(appears).toMatchObject({ kind: "found", digest: DIGEST_A });

    calls = 0;
    const never = await resolve(async () => {
      calls++;
      return { failures: [{ failureCode: "ImageNotFound" }] } as any;
    });
    expect(never).toEqual({ kind: "missing" });
    expect(calls).toBe(5);
  });

  it("reports a missing repository at once, and anything else it can't read as unknown", async () => {
    let calls = 0;
    const noRepository = await resolve(async () => {
      calls++;
      throw new RepositoryNotFoundException({ message: "not found", $metadata: {} });
    });
    expect(noRepository).toEqual({ kind: "missing" });
    expect(calls).toBe(1);

    const denied = await resolve(async () => {
      throw new Error("AccessDenied");
    });
    expect(denied).toEqual({ kind: "unknown" });

    const badDigest = await resolve(async () => found({ imageId: { imageDigest: "sha256:x" } }));
    expect(badDigest).toEqual({ kind: "unknown" });
  });

  it("returns unknown for a non-ECR registry or an unparseable reference without asking", async () => {
    let called = false;
    const send = async () => {
      called = true;
      return {} as any;
    };
    const other = await resolveEcrImageDigest(
      {
        imageReference: "registry.digitalocean.com/trigger-deployments/proj_abc:v1",
        registryConfig: { host: "registry.digitalocean.com", namespace: "trigger-deployments" },
      },
      send
    );
    expect(other).toEqual({ kind: "unknown", unsupported: true });
    expect(await resolve(send, `${ECR_HOST}/deployments-test/proj_abc`)).toEqual({
      kind: "unknown",
      unsupported: true,
    });
    expect(called).toBe(false);
  });
});

describe("createBatchGetImageSender", () => {
  const TAG = "v1.prod.a1b2c3d4";
  const REFERENCE = `${ECR_HOST}/deployments-test/proj_abc:${TAG}`;
  const roleConfig: RegistryConfig = {
    ...ecrConfig,
    ecrAssumeRoleArn: "arn:aws:iam::123456789012:role/registry",
    ecrAssumeRoleExternalId: "registry-external-id",
  };
  const entries = [{ imageId: { imageDigest: DIGEST_A, imageTag: TAG } }];
  const lookup = (
    send: ReturnType<typeof createBatchGetImageSender>,
    registryConfig: RegistryConfig = roleConfig
  ) =>
    resolveEcrImageDigest({ imageReference: REFERENCE, registryConfig }, send, { min: 1, max: 1 });
  const operations = (calls: Array<{ operation: string }>, operation: string) =>
    calls.filter((call) => call.operation === operation);

  it("keeps one client and one role session for every lookup", async () => {
    // Catches: a new client (new connections, a new STS call) per lookup, the stalls this removes,
    // or ECR signed with anything but the registry role's session.
    const { aws, calls } = await startAws({ entries });
    const send = createBatchGetImageSender({ aws });

    for (let i = 0; i < 3; i++) {
      expect(await lookup(send)).toMatchObject({ kind: "found", digest: DIGEST_A });
    }
    const [assume, ...more] = operations(calls, "AssumeRole");
    expect(more).toEqual([]);
    expect(assume.input).toMatchObject({
      RoleArn: roleConfig.ecrAssumeRoleArn,
      ExternalId: roleConfig.ecrAssumeRoleExternalId,
    });
    const gets = operations(calls, "BatchGetImage");
    expect(gets).toHaveLength(3);
    for (const get of gets) expect((get as { signedBy: string }).signedBy).toBe(READ_ROLE_KEY);
  });

  it("asks for a new role session 5 minutes before the old one ends", async () => {
    // Catches: credentials kept until they expire, so a lookup signs with ones that run out.
    const { aws, calls } = await startAws({
      entries,
      expiration: new Date(Date.now() + 4 * 60_000).toISOString(),
    });
    const send = createBatchGetImageSender({ aws });
    expect(await lookup(send)).toMatchObject({ kind: "found" });
    const afterFirst = operations(calls, "AssumeRole").length;
    expect(await lookup(send)).toMatchObject({ kind: "found" });
    // Under 5 minutes left: the next lookup asks for a new session rather than reusing it.
    expect(operations(calls, "AssumeRole").length).toBeGreaterThan(afterFirst);
  });

  it("sends a stalled request again within its limit", { timeout: 20_000 }, async () => {
    // Catches: a request with no limit of its own, which holds the lookup until finalize's digest
    // check gives up and refuses the deploy, when sending it again would have answered at once.
    // The sender is called directly: the lookup's own retries would hide the loss of the SDK's.
    for (const stall of ["AssumeRole", "BatchGetImage"] as const) {
      const { aws, calls, cut } = await startAws({ entries, hangOnce: stall });
      const send = createBatchGetImageSender({ aws, callTimeoutMs: 1_000 });
      const out = await send({
        region: "us-east-1",
        assumeRole: {
          roleArn: roleConfig.ecrAssumeRoleArn,
          externalId: roleConfig.ecrAssumeRoleExternalId,
        },
        registryId: "123456789012",
        repositoryName: "deployments-test/proj_abc",
        imageIds: [{ imageTag: TAG }],
      });
      expect(out.images?.[0]?.imageId?.imageDigest).toBe(DIGEST_A);
      expect(operations(calls, stall)).toHaveLength(2);
      // Sent again on the same client and session, not after dropping them.
      expect(
        operations(calls, "BatchGetImage").length + operations(calls, "AssumeRole").length
      ).toBe(3);
      const deadline = performance.now() + 2_000;
      while (!cut.includes(stall) && performance.now() < deadline) await sleep(10);
      expect(cut, `the stalled ${stall} request was never cut off`).toContain(stall);
    }
  });

  it("keeps a separate client and session for each registry role", async () => {
    // Catches: a client keyed on the region alone, so a lookup in one registry (v3 or v4) reads
    // with the other registry's role.
    const { aws, calls } = await startAws({ entries });
    const send = createBatchGetImageSender({ aws });
    const otherRole: RegistryConfig = {
      ...roleConfig,
      ecrAssumeRoleArn: "arn:aws:iam::123456789012:role/registry-v4",
    };
    expect(await lookup(send)).toMatchObject({ kind: "found" });
    expect(await lookup(send, otherRole)).toMatchObject({ kind: "found" });
    expect(await lookup(send)).toMatchObject({ kind: "found" });
    expect(operations(calls, "AssumeRole").map((call) => call.input.RoleArn)).toEqual([
      roleConfig.ecrAssumeRoleArn,
      otherRole.ecrAssumeRoleArn,
    ]);
  });

  it("keeps the client when the repository is missing", async () => {
    // Catches: a missing repository (an answer, not a fault) dropping the client and its session.
    // The sender is called directly: ECR's error arrives as a plain Error with only `__type`.
    const { aws, calls } = await startAws({
      entries,
      ecrErrorOn: { nth: 1, code: "RepositoryNotFoundException" },
    });
    const send = createBatchGetImageSender({ aws });
    const input = {
      region: "us-east-1",
      assumeRole: {
        roleArn: roleConfig.ecrAssumeRoleArn,
        externalId: roleConfig.ecrAssumeRoleExternalId,
      },
      registryId: "123456789012",
      repositoryName: "deployments-test/proj_abc",
      imageIds: [{ imageTag: TAG }],
    };
    await expect(send(input)).rejects.toMatchObject({ __type: "RepositoryNotFoundException" });
    expect((await send(input)).images?.[0]?.imageId?.imageDigest).toBe(DIGEST_A);
    expect(operations(calls, "AssumeRole")).toHaveLength(1);
  });

  it("cuts a response that stalls after it starts", { timeout: 20_000 }, async () => {
    // Catches: no limit once a response has started, so a body that never finishes holds the
    // lookup (finalize waits on it with no limit of its own).
    for (const stall of ["AssumeRole", "BatchGetImage"] as const) {
      const { aws, cut } = await startAws({ entries, stallBodyOnce: stall });
      const send = createBatchGetImageSender({ aws, idleTimeoutMs: 500 });
      expect(await lookup(send)).toMatchObject({ kind: "found", digest: DIGEST_A });
      expect(cut).toContain(stall);
    }
  });

  it("drops the client when a lookup runs past its deadline", { timeout: 20_000 }, async () => {
    // Catches: a hang the request limits don't see (a response that trickles in forever) keeping
    // the shared client, so every later lookup on it waits too.
    const { aws, calls } = await startAws({ entries, trickleOnce: "BatchGetImage" });
    const send = createBatchGetImageSender({ aws, sendDeadlineMs: 1_000 });
    expect(await lookup(send)).toMatchObject({ kind: "found", digest: DIGEST_A });
    // The lookup asked again on a new client, with a new role session.
    expect(operations(calls, "AssumeRole")).toHaveLength(2);
  });

  it("starts with a new client and role session after a request fails", async () => {
    // Catches: a client whose session was revoked (or whose connections hang) kept for every
    // later lookup, refusing deploys until the session would have expired.
    const { aws, calls } = await startAws({
      entries,
      ecrErrorOn: { nth: 1, code: "AccessDeniedException" },
    });
    const send = createBatchGetImageSender({ aws });
    // The lookup asks again after the failure, on a new client.
    expect(await lookup(send)).toMatchObject({ kind: "found", digest: DIGEST_A });
    expect(operations(calls, "AssumeRole")).toHaveLength(2);
    expect(operations(calls, "BatchGetImage")).toHaveLength(2);
  });

  it("signs with the task's own credentials when no registry role is set", async () => {
    // Catches: an STS call with no role to assume, or a role assumed when the registry needs none.
    const { aws, calls } = await startAws({ entries });
    const send = createBatchGetImageSender({ aws });
    expect(await lookup(send, ecrConfig)).toMatchObject({ kind: "found", digest: DIGEST_A });
    expect(operations(calls, "AssumeRole")).toEqual([]);
    expect(operations(calls, "BatchGetImage")).toEqual([
      expect.objectContaining({ signedBy: BASE.accessKeyId }),
    ]);
  });
});
