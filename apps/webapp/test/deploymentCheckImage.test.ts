import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { type RegistryConfig } from "~/v3/registryConfig.server";
import {
  lookupDeploymentCheckTag,
  readDeploymentCheckImage,
} from "~/v3/services/deploymentCheckImage.server";
import {
  type Aws,
  BASE,
  type Entry,
  READ_ROLE_KEY,
  READ_ROLE_TOKEN,
  startAws,
} from "./utils/fakeAws";

const HOST = "123456789012.dkr.ecr.us-east-1.amazonaws.com";
const PROJECT = "proj_abc123";
const REPO = `deployments-test/${PROJECT}`;
const OCI = "application/vnd.oci.image.manifest.v1+json";
const config: RegistryConfig = { host: HOST, namespace: "deployments-test" };
const readRole = {
  roleArn: "arn:aws:iam::123456789012:role/deployment-checks-ecr-read-test",
  externalId: "deployment-checks-test",
};

const digestOf = (s: string) => `sha256:${createHash("sha256").update(s).digest("hex")}`;
const blob = (n: number) => `sha256:${n.toString(16).padStart(64, "0")}`;

function manifestWith(layers: string[], configDigest = blob(9999)) {
  return JSON.stringify({
    schemaVersion: 2,
    mediaType: OCI,
    config: {
      mediaType: "application/vnd.oci.image.config.v1+json",
      digest: configDigest,
      size: 10,
    },
    layers: layers.map((digest) => ({
      mediaType: "application/vnd.oci.image.layer.v1.tar+gzip",
      digest,
      size: 10,
    })),
  });
}

function read(
  manifest: string,
  aws: Aws,
  {
    digest = digestOf(manifest),
    projectRef = PROJECT,
    registryConfig = config,
    imageReference = `${HOST}/${REPO}:20260101.1.prod@${digest}`,
    withRole = true,
    timeoutMs,
    callTimeoutMs,
  }: {
    digest?: string;
    projectRef?: string;
    registryConfig?: RegistryConfig;
    imageReference?: string;
    withRole?: boolean;
    timeoutMs?: number;
    callTimeoutMs?: number;
  } = {}
) {
  return readDeploymentCheckImage(
    {
      imageReference,
      imageDigest: digest,
      projectRef,
      registryConfig,
      ...(withRole ? { readRole } : {}),
    },
    { aws, ...(timeoutMs ? { timeoutMs } : {}), ...(callTimeoutMs ? { callTimeoutMs } : {}) }
  );
}

/** Polls until `done()` holds, for at most 2 s. */
async function eventually(done: () => boolean) {
  const deadline = performance.now() + 2_000;
  while (!done() && performance.now() < deadline) await sleep(10);
  return done();
}

describe("readDeploymentCheckImage", () => {
  it("returns the manifest as ECR gave it and one URL per blob it names", async () => {
    // Catches: a URL missing for the config or a layer (the check can't read the image), a repeated
    // layer asked for twice, the manifest re-encoded (its digest would no longer match), or the
    // lookup going to another repository or registry.
    const manifest = manifestWith([blob(1), blob(2), blob(1)]);
    const { aws, ecrCalls } = await startAws({
      entries: [{ imageManifest: manifest, imageManifestMediaType: OCI }],
    });

    const result = await read(manifest, aws);
    expect(result.kind).toBe("read");
    const image = result.kind === "read" ? result.image : undefined;

    expect(image?.manifest).toBe(manifest);
    expect(image?.mediaType).toBe(OCI);
    expect(Object.keys(image?.blobUrls ?? {}).sort()).toEqual(
      [blob(1), blob(2), blob(9999)].sort()
    );
    const [batch, ...urls] = ecrCalls();
    expect(batch.operation).toBe("BatchGetImage");
    expect(batch.input).toEqual({
      registryId: "123456789012",
      repositoryName: REPO,
      // No acceptedMediaTypes: ECR returns the manifest as stored, so an index reads as one.
      imageIds: [{ imageDigest: digestOf(manifest) }],
    });
    expect(urls.map((call) => call.operation)).toEqual(Array(3).fill("GetDownloadUrlForLayer"));
    expect(urls.map((call) => call.input.repositoryName)).toEqual(Array(3).fill(REPO));
    // Each URL is the one ECR gave for that blob, not another blob's.
    for (const [digest, url] of Object.entries(image?.blobUrls ?? {})) {
      expect(url).toBe(`https://layers.s3.us-east-1.amazonaws.com/${digest}?X-Amz-Signature=s`);
    }
  });

  it("assumes the read role for this project, and reads ECR only as that role", async () => {
    // Catches: a swapped role ARN or external ID, a missing or renamed ProjectRef tag (the role's
    // trust refuses it and the policy matches no repository), or ECR read with the task's own or
    // the push credentials instead of the read role's session.
    const manifest = manifestWith([blob(1)]);
    const { aws, calls, ecrCalls } = await startAws({
      entries: [{ imageManifest: manifest, imageManifestMediaType: OCI }],
    });

    expect(await read(manifest, aws)).toMatchObject({ kind: "read" });

    const [assume] = calls;
    expect(assume.operation).toBe("AssumeRole");
    expect(assume.signedBy).toBe(BASE.accessKeyId);
    expect(assume.input).toMatchObject({
      Action: "AssumeRole",
      RoleArn: readRole.roleArn,
      ExternalId: readRole.externalId,
      DurationSeconds: "900",
      "Tags.member.1.Key": "ProjectRef",
      "Tags.member.1.Value": PROJECT,
    });
    expect(String(assume.input.RoleSessionName)).toMatch(new RegExp(`^dc-${PROJECT}-[0-9]+$`));
    expect(ecrCalls().length).toBeGreaterThan(0);
    for (const call of ecrCalls()) {
      expect(call.signedBy).toBe(READ_ROLE_KEY);
      expect(call.sessionToken).toBe(READ_ROLE_TOKEN);
    }
  });

  it("reads a digest with several tags, but not different images under one digest", async () => {
    // Catches: ECR's one-entry-per-tag answer read as a failure, or an inconsistent answer trusted.
    const manifest = manifestWith([blob(1)]);
    const same = await startAws({
      entries: [
        { imageManifest: manifest, imageManifestMediaType: OCI },
        { imageManifest: manifest, imageManifestMediaType: OCI },
      ],
    });
    expect(await read(manifest, same.aws)).toMatchObject({ kind: "read" });
    const different = await startAws({
      entries: [
        { imageManifest: manifest, imageManifestMediaType: OCI },
        { imageManifest: manifestWith([blob(2)]), imageManifestMediaType: OCI },
      ],
    });
    expect(await read(manifest, different.aws)).toMatchObject({ kind: "unreadable" });
  });

  it("says why it can't read an image, without asking for URLs", async () => {
    // Catches: URLs minted (and sent) for an image the check can't take anyway, or such an image
    // retried as if a later read could give it.
    const manifest = manifestWith([blob(1)]);
    const cases: Array<{
      entries: Entry[];
      failures?: Array<{ failureCode: string }>;
      digest?: string;
      kind?: string;
      reason?: string;
    }> = [
      // No manifest and no reason may be ECR answering late: worth another read.
      { entries: [], kind: "retry", reason: "no manifest" },
      // An image ECR can't find may be one it can't see yet: worth another read, and ECR's code
      // says which it was.
      {
        entries: [],
        failures: [{ failureCode: "ImageNotFound" }],
        kind: "retry",
        reason: "no manifest (ImageNotFound)",
      },
      // A manifest over 1 MiB.
      {
        entries: [
          {
            imageManifest: JSON.stringify({
              ...JSON.parse(manifestWith([blob(1)])),
              annotations: { pad: "x".repeat(1024 * 1024) },
            }),
            imageManifestMediaType: OCI,
          },
        ],
      },
      {
        entries: [
          {
            imageManifest: manifest,
            imageManifestMediaType: "application/vnd.oci.image.index.v1+json",
          },
        ],
      },
      { entries: [{ imageManifest: manifest, imageManifestMediaType: OCI }], digest: blob(42) },
      {
        entries: [
          {
            imageManifest: manifestWith(Array.from({ length: 129 }, (_, i) => blob(i + 1))),
            imageManifestMediaType: OCI,
          },
        ],
      },
      { entries: [{ imageManifest: manifestWith([]), imageManifestMediaType: OCI }] },
      { entries: [{ imageManifest: manifestWith(["latest"]), imageManifestMediaType: OCI }] },
      { entries: [{ imageManifest: "not json", imageManifestMediaType: OCI }] },
      // No media type from ECR, and none of its own.
      {
        entries: [
          { imageManifest: JSON.stringify({ ...JSON.parse(manifest), mediaType: undefined }) },
        ],
      },
      // No media type from ECR, and an index, even one that claims to be an image.
      {
        entries: [
          {
            imageManifest: JSON.stringify({
              schemaVersion: 2,
              mediaType: "application/vnd.oci.image.index.v1+json",
              manifests: [],
            }),
          },
        ],
      },
      { entries: [{ imageManifest: JSON.stringify({ ...JSON.parse(manifest), manifests: [] }) }] },
    ];
    for (const { entries, failures, digest, kind = "unreadable", reason } of cases) {
      const m = entries[0]?.imageManifest ?? manifest;
      const { aws, ecrCalls } = await startAws({ entries, failures });
      expect(await read(m, aws, { digest: digest ?? digestOf(m) })).toMatchObject({
        kind,
        ...(reason ? { reason } : {}),
      });
      expect(ecrCalls().some((call) => call.operation === "GetDownloadUrlForLayer")).toBe(false);
    }
  });

  it("takes the manifest's own media type when ECR leaves it out", async () => {
    // Catches: an image refused, or read again for good, because ECR's answer had no media type.
    const manifest = manifestWith([blob(1)]);
    const { aws } = await startAws({ entries: [{ imageManifest: manifest }] });
    expect(await read(manifest, aws)).toMatchObject({ kind: "read", image: { mediaType: OCI } });
    // The type the manifest declares, not a fixed one.
    const DOCKER = "application/vnd.docker.distribution.manifest.v2+json";
    const docker = JSON.stringify({ ...JSON.parse(manifest), mediaType: DOCKER });
    const fromDocker = await startAws({ entries: [{ imageManifest: docker }] });
    expect(await read(docker, fromDocker.aws)).toMatchObject({
      kind: "read",
      image: { mediaType: DOCKER },
    });
  });

  it("reads an image with as many layers as the cap allows", async () => {
    // Catches: the layer cap moved by one, so an image the checker takes is refused (or the
    // reverse), out of step with the checker's own cap of 128 layers plus the config.
    const manifest = manifestWith(Array.from({ length: 128 }, (_, i) => blob(i + 1)));
    const { aws, ecrCalls } = await startAws({
      entries: [{ imageManifest: manifest, imageManifestMediaType: OCI }],
    });
    const result = await read(manifest, aws);
    expect(result.kind).toBe("read");
    expect(Object.keys(result.kind === "read" ? result.image.blobUrls : {})).toHaveLength(129);
    expect(ecrCalls().filter((call) => call.operation === "GetDownloadUrlForLayer")).toHaveLength(
      129
    );
  });

  it("reads again later when ECR fails or hands back an unusable URL, but not when access is refused", async () => {
    // Catches: an ECR error thrown into the check job, or a URL for another blob, a plain http URL
    // or a missing one passed on to the check.
    const manifest = manifestWith([blob(1)]);
    const entries = [{ imageManifest: manifest, imageManifestMediaType: OCI }];
    const failing = await startAws({ entries, ecrError: "RepositoryNotFoundException" });
    expect(await read(manifest, failing.aws)).toMatchObject({ kind: "retry" });
    // Access refused is the read role's setup: not worth reading again at once.
    // The ECR client hands this back as a plain Error with the code on __type, in any of its forms.
    for (const ecrError of [
      "AccessDeniedException",
      "com.amazonaws.ecr#AccessDeniedException",
      "AccessDeniedException:http://internal.amazon.com/coral/com.amazon.coral.service/",
    ]) {
      const refused = await startAws({ entries, ecrError });
      expect(await read(manifest, refused.aws)).toMatchObject({
        kind: "not_configured",
        reason: "AccessDeniedException: made up",
      });
    }
    for (const url of [
      (d: string) => ({
        layerDigest: blob(77),
        downloadUrl: `https://x.s3.us-east-1.amazonaws.com/${d}`,
      }),
      (d: string) => ({ layerDigest: d, downloadUrl: `http://x.s3.us-east-1.amazonaws.com/${d}` }),
      (d: string) => ({ layerDigest: d }),
      (d: string) => ({ layerDigest: d, downloadUrl: `https://x/${"y".repeat(8 * 1024)}` }),
    ]) {
      const { aws } = await startAws({ entries, url });
      expect(await read(manifest, aws)).toMatchObject({ kind: "retry" });
    }
  });

  it("gives up after its time limit, cutting off the request still in flight", async () => {
    // Catches: a hung ECR or STS call holding the check job until the queue redelivers it, or a
    // timed-out read that keeps its requests open.
    const manifest = manifestWith([blob(1)]);
    const entries = [{ imageManifest: manifest, imageManifestMediaType: OCI }];

    const ecrHangs = await startAws({ entries, hang: "BatchGetImage" });
    expect(await read(manifest, ecrHangs.aws, { timeoutMs: 200 })).toMatchObject({ kind: "retry" });
    expect(
      await eventually(() => ecrHangs.cut.includes("BatchGetImage")),
      "the hung ECR request was never cut off"
    ).toBe(true);

    const stsHangs = await startAws({ entries, hang: "AssumeRole" });
    expect(await read(manifest, stsHangs.aws, { timeoutMs: 200 })).toMatchObject({ kind: "retry" });
    expect(
      await eventually(() => stsHangs.cut.includes("AssumeRole")),
      "the hung STS request was never cut off"
    ).toBe(true);
    expect(stsHangs.ecrCalls()).toEqual([]);
  });

  it("keeps the read role session for the project's next reads, and never lends it to another project", async () => {
    // Catches: the role assumed again on every read (a fresh STS call and fresh connections each
    // time, the stalls this cache removes), or one project's credentials used for another's
    // repository.
    const manifest = manifestWith([blob(1)]);
    const { aws, calls, ecrCalls } = await startAws({
      entries: [{ imageManifest: manifest, imageManifestMediaType: OCI }],
    });
    const assumed = () => calls.filter((call) => call.operation === "AssumeRole");

    expect(await read(manifest, aws)).toMatchObject({ kind: "read" });
    expect(await read(manifest, aws)).toMatchObject({ kind: "read" });
    expect(assumed()).toHaveLength(1);
    expect(ecrCalls().filter((call) => call.operation === "BatchGetImage")).toHaveLength(2);

    const other = "proj_other";
    expect(
      await read(manifest, aws, {
        projectRef: other,
        imageReference: `${HOST}/deployments-test/${other}:20260101.1.prod@${digestOf(manifest)}`,
      })
    ).toMatchObject({ kind: "read" });
    expect(assumed().map((call) => call.input["Tags.member.1.Value"])).toEqual([PROJECT, other]);
  });

  it("keeps a separate session for each read role", async () => {
    // Catches: a session key without the role, so a project's session from one role (or external
    // ID) is reused after the read role changes.
    const manifest = manifestWith([blob(1)]);
    const { aws, calls } = await startAws({
      entries: [{ imageManifest: manifest, imageManifestMediaType: OCI }],
    });
    const otherRole = { ...readRole, externalId: "deployment-checks-test-2" };
    expect(await read(manifest, aws)).toMatchObject({ kind: "read" });
    expect(
      await readDeploymentCheckImage(
        {
          imageReference: `${HOST}/${REPO}:20260101.1.prod@${digestOf(manifest)}`,
          imageDigest: digestOf(manifest),
          projectRef: PROJECT,
          registryConfig: config,
          readRole: otherRole,
        },
        { aws }
      )
    ).toMatchObject({ kind: "read" });
    expect(
      calls.filter((call) => call.operation === "AssumeRole").map((call) => call.input.ExternalId)
    ).toEqual([readRole.externalId, otherRole.externalId]);
  });

  it("assumes the role again when its session has under 5 minutes left", async () => {
    // Catches: a cached session used until it expires, so a read can start on credentials that
    // run out partway through it.
    const manifest = manifestWith([blob(1)]);
    const { aws, calls } = await startAws({
      entries: [{ imageManifest: manifest, imageManifestMediaType: OCI }],
      expiration: new Date(Date.now() + 4 * 60_000).toISOString(),
    });
    expect(await read(manifest, aws)).toMatchObject({ kind: "read" });
    expect(await read(manifest, aws)).toMatchObject({ kind: "read" });
    expect(calls.filter((call) => call.operation === "AssumeRole")).toHaveLength(2);
  });

  it("assumes the role again after a read that failed", async () => {
    // Catches: a session whose credentials were refused, or whose connections hang, kept for the
    // project's reads for the next 10 minutes.
    const manifest = manifestWith([blob(1)]);
    const entries = [{ imageManifest: manifest, imageManifestMediaType: OCI }];
    const { aws, calls } = await startAws({
      entries,
      ecrErrorOn: { nth: 1, code: "RepositoryNotFoundException" },
    });
    expect(await read(manifest, aws)).toMatchObject({ kind: "retry" });
    expect(await read(manifest, aws)).toMatchObject({ kind: "read" });
    expect(calls.filter((call) => call.operation === "AssumeRole")).toHaveLength(2);
  });

  it("tries a read that fails on a stored session again on a fresh one", async () => {
    // Catches: a stored session that has gone bad since (sessions revoked, the role changed)
    // answering for the project, so its next deploy is refused when a fresh session would read it.
    const manifest = manifestWith([blob(1)]);
    const { aws, calls } = await startAws({
      entries: [{ imageManifest: manifest, imageManifestMediaType: OCI }],
      ecrErrorOn: { nth: 2, code: "AccessDeniedException" },
    });
    expect(await read(manifest, aws)).toMatchObject({ kind: "read" });
    expect(await read(manifest, aws)).toMatchObject({ kind: "read" });
    expect(calls.filter((call) => call.operation === "AssumeRole")).toHaveLength(2);
  });

  it("gets a new STS client after a read times out waiting for that client's own credentials", async () => {
    // Catches: an STS client whose credential lookup hangs kept for later reads (the SDK only
    // honours the abort once a request is on the wire), or a late failure dropping a newer client.
    const manifest = manifestWith([blob(1)]);
    const { aws } = await startAws({
      entries: [{ imageManifest: manifest, imageManifestMediaType: OCI }],
    });
    let lookups = 0;
    const hangsFirst = {
      ...aws,
      credentials: () => (++lookups === 1 ? new Promise<never>(() => {}) : Promise.resolve(BASE)),
    };
    const readWith = (timeoutMs: number) =>
      readDeploymentCheckImage(
        {
          imageReference: `${HOST}/${REPO}:20260101.1.prod@${digestOf(manifest)}`,
          imageDigest: digestOf(manifest),
          projectRef: PROJECT,
          registryConfig: config,
          readRole,
        },
        { aws: hangsFirst, timeoutMs }
      );
    expect(await readWith(300)).toMatchObject({ kind: "retry" });
    expect(await readWith(2_000)).toMatchObject({ kind: "read" });
    expect(lookups).toBe(2);
  });

  it("keeps a newer STS client when an older read on a stuck one times out later", async () => {
    // Catches: dropping the STS client by key instead of by instance, so a read that times out
    // late on the stuck client throws away the healthy client another read has stored since.
    const manifest = manifestWith([blob(1)]);
    const { aws } = await startAws({
      entries: [{ imageManifest: manifest, imageManifestMediaType: OCI }],
    });
    let lookups = 0;
    // Each STS client asks once and keeps the answer: the first one's never comes.
    const hangsFirst = {
      ...aws,
      credentials: () => (++lookups === 1 ? new Promise<never>(() => {}) : Promise.resolve(BASE)),
    };
    const readAs = (projectRef: string, timeoutMs: number) =>
      readDeploymentCheckImage(
        {
          imageReference: `${HOST}/deployments-test/${projectRef}:20260101.1.prod@${digestOf(manifest)}`,
          imageDigest: digestOf(manifest),
          projectRef,
          registryConfig: config,
          readRole,
        },
        { aws: hangsFirst, timeoutMs }
      );

    // Two reads wait on the stuck client; the first times out and drops it.
    const late = readAs("proj_late", 1_500);
    expect(await readAs("proj_early", 300)).toMatchObject({ kind: "retry" });
    // A new read stores a healthy client before the second stuck read times out.
    expect(await readAs("proj_fresh", 1_000)).toMatchObject({ kind: "read" });
    expect(await late).toMatchObject({ kind: "retry" });
    // Another project's first read still uses that healthy client: no third credential lookup.
    expect(await readAs("proj_other", 1_000)).toMatchObject({ kind: "read" });
    expect(lookups).toBe(2);
  });

  it("leaves images outside the configured ECR registry alone", async () => {
    // Catches: a lookup for an image the platform doesn't own, or on a non-ECR registry.
    const manifest = manifestWith([blob(1)]);
    const { aws, calls } = await startAws({
      entries: [{ imageManifest: manifest, imageManifestMediaType: OCI }],
    });
    const digest = digestOf(manifest);
    // A reference for another registry is a settings mismatch: another host may read it.
    expect(
      await read(manifest, aws, { imageReference: `other.example.com/${REPO}:t@${digest}` })
    ).toMatchObject({ kind: "not_configured" });
    expect(
      await read(manifest, aws, {
        imageReference: `registry.example.com/${REPO}:t@${digest}`,
        registryConfig: { host: "registry.example.com", namespace: "x" },
      })
    ).toMatchObject({ kind: "not_configured" });
    expect(calls).toEqual([]);
  });

  it("reads only the project's own repository", async () => {
    // Catches: a deployment whose image reference names another project's repository being read
    // with this project's read role, or a ref that only shares a prefix passing the check.
    const manifest = manifestWith([blob(1)]);
    const { aws, calls } = await startAws({
      entries: [{ imageManifest: manifest, imageManifestMediaType: OCI }],
    });
    for (const projectRef of ["proj_other", "proj_abc", "proj_abc1234", ""]) {
      expect(await read(manifest, aws, { projectRef })).toMatchObject({ kind: "unreadable" });
    }
    expect(calls).toEqual([]);
  });

  it("reads nothing without a read role", async () => {
    // Catches: falling back to other registry credentials (the push role) when the read role
    // isn't configured.
    const manifest = manifestWith([blob(1)]);
    const { aws, calls } = await startAws({
      entries: [{ imageManifest: manifest, imageManifestMediaType: OCI }],
    });
    expect(
      await read(manifest, aws, {
        withRole: false,
        registryConfig: {
          ...config,
          ecrAssumeRoleArn: "arn:aws:iam::123456789012:role/push",
          ecrAssumeRoleExternalId: "x",
        },
      })
    ).toMatchObject({ kind: "not_configured" });
    expect(calls).toEqual([]);
  });

  it("reads nothing when the read role can't be assumed", async () => {
    // Catches: going on to ECR with some other identity after STS refuses.
    const manifest = manifestWith([blob(1)]);
    const { aws, calls, ecrCalls } = await startAws({
      entries: [{ imageManifest: manifest, imageManifestMediaType: OCI }],
      stsDenied: true,
    });
    expect(await read(manifest, aws)).toMatchObject({ kind: "not_configured" });
    expect(calls.map((call) => call.operation)).toEqual(["AssumeRole"]);
    expect(ecrCalls()).toEqual([]);
  });
});

describe("lookupDeploymentCheckTag", () => {
  const TAG = "20260101.1.prod";
  function lookup(
    aws: Aws,
    {
      imageReference = `${HOST}/${REPO}:${TAG}@${blob(5)}`,
      withRole = true,
      timeoutMs,
      callTimeoutMs,
    }: {
      imageReference?: string;
      withRole?: boolean;
      timeoutMs?: number;
      callTimeoutMs?: number;
    } = {}
  ) {
    return lookupDeploymentCheckTag(
      {
        imageReference,
        projectRef: PROJECT,
        registryConfig: config,
        ...(withRole ? { readRole } : {}),
      },
      { aws, ...(timeoutMs ? { timeoutMs } : {}), ...(callTimeoutMs ? { callTimeoutMs } : {}) }
    );
  }

  it("gives the digest ECR names for the tag, whatever the manifest is", async () => {
    // Catches: a lookup by the stored digest instead of the tag, one that reads the image or asks
    // for URLs, one that refuses an index or an image the check can't take (only its digest is
    // wanted), or a digest other than ECR's, such as the manifest's own hash.
    const manifest = manifestWith([blob(1)]);
    const index = JSON.stringify({
      schemaVersion: 2,
      mediaType: "application/vnd.oci.image.index.v1+json",
      manifests: [],
    });
    const cases: Array<[Entry, string]> = [
      [
        { imageId: { imageDigest: digestOf(manifest), imageTag: TAG }, imageManifest: manifest },
        digestOf(manifest),
      ],
      [
        { imageId: { imageDigest: digestOf(index), imageTag: TAG }, imageManifest: index },
        digestOf(index),
      ],
      // ECR's digest, not the manifest's hash: it names what the tag points to.
      [{ imageId: { imageDigest: blob(77), imageTag: TAG }, imageManifest: manifest }, blob(77)],
    ];
    for (const [entry, digest] of cases) {
      const { aws, ecrCalls } = await startAws({ entries: [entry] });
      expect(await lookup(aws)).toEqual({ kind: "found", digest });
      expect(ecrCalls()).toEqual([
        expect.objectContaining({
          operation: "BatchGetImage",
          input: {
            registryId: "123456789012",
            repositoryName: REPO,
            imageIds: [{ imageTag: TAG }],
          },
          signedBy: READ_ROLE_KEY,
        }),
      ]);
    }
  });

  it("says why it can't look the tag up, like a read", async () => {
    // Catches: a tag ECR can't find taken as final, access refused read again, or a lookup
    // outside the project's own repository or without the read role.
    const missing = await startAws({ failures: [{ failureCode: "ImageNotFound" }] });
    expect(await lookup(missing.aws)).toEqual({
      kind: "retry",
      reason: "no manifest (ImageNotFound)",
    });
    const refused = await startAws({ ecrError: "AccessDeniedException" });
    expect(await lookup(refused.aws)).toMatchObject({ kind: "not_configured" });
    const other = await startAws();
    expect(
      await lookup(other.aws, { imageReference: `${HOST}/deployments-test/proj_other:${TAG}` })
    ).toMatchObject({ kind: "unreadable", reason: "repository is not the project's" });
    const noRole = await startAws();
    expect(await lookup(noRole.aws, { withRole: false })).toMatchObject({
      kind: "not_configured",
    });
    expect([...other.calls, ...noRole.calls]).toHaveLength(0);
    // An entry with no digest and no manifest is ECR's fault: asked again later.
    const empty = await startAws({ entries: [{ imageId: { imageTag: TAG } }] });
    expect(await lookup(empty.aws)).toEqual({
      kind: "retry",
      reason: "no sha256 digest for the tag",
    });
    // So is a digest that isn't sha256, or none at all, even with a manifest to hash: only ECR's
    // digest names what the tag points to.
    for (const imageId of [{ imageDigest: "sha512:abc", imageTag: TAG }, undefined]) {
      const noDigest = await startAws({
        entries: [{ imageId, imageManifest: manifestWith([blob(1)]), imageManifestMediaType: OCI }],
      });
      expect(await lookup(noDigest.aws)).toEqual({
        kind: "retry",
        reason: "no sha256 digest for the tag",
      });
    }
  });

  it("gives up after its time limit, cutting off the request still in flight", async () => {
    // Catches: a hung ECR call holding the check job until the queue redelivers it.
    const hangs = await startAws({ hang: "BatchGetImage" });
    expect(await lookup(hangs.aws, { timeoutMs: 200 })).toMatchObject({ kind: "retry" });
    expect(
      await eventually(() => hangs.cut.includes("BatchGetImage")),
      "the hung ECR request was never cut off"
    ).toBe(true);
  });

  it("sends a stalled request again within its time limit", { timeout: 20_000 }, async () => {
    // Catches: a request with no limit of its own, which holds the lookup until the digest check
    // gives up and refuses the deploy, when sending it again would have answered at once.
    const manifest = manifestWith([blob(1)]);
    for (const stall of ["AssumeRole", "BatchGetImage"] as const) {
      const { aws, calls, cut } = await startAws({
        entries: [{ imageId: { imageDigest: digestOf(manifest), imageTag: TAG } }],
        hangOnce: stall,
      });
      expect(await lookup(aws, { callTimeoutMs: 1_000, timeoutMs: 8_000 })).toEqual({
        kind: "found",
        digest: digestOf(manifest),
      });
      expect(calls.filter((call) => call.operation === stall)).toHaveLength(2);
      expect(
        await eventually(() => cut.includes(stall)),
        `the stalled ${stall} request was never cut off`
      ).toBe(true);
    }
  });
});
