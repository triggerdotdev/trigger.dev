import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getDeploymentImageRef } from "../app/v3/getDeploymentImageRef.server";

const REGISTRY_HOST = "123456789012.dkr.ecr.us-east-1.amazonaws.com";
const NAMESPACE = "trigger";
const PROJECT_REF = "proj_ecrcredentials";

const DEFAULT_ACCESS_KEY_ID = "AKIADEFAULTCHAINTEST";
const ASSUMED_ACCESS_KEY_ID = "ASIAASSUMEDROLETEST";

const ASSUME_ROLE_RESPONSE = `<AssumeRoleResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/">
  <AssumeRoleResult>
    <AssumedRoleUser>
      <Arn>arn:aws:sts::123456789012:assumed-role/ecr-push/test</Arn>
      <AssumedRoleId>AROAEXAMPLEROLEID:test</AssumedRoleId>
    </AssumedRoleUser>
    <Credentials>
      <AccessKeyId>${ASSUMED_ACCESS_KEY_ID}</AccessKeyId>
      <SecretAccessKey>assumed-secret</SecretAccessKey>
      <SessionToken>assumed-session-token</SessionToken>
      <Expiration>2099-01-01T00:00:00Z</Expiration>
    </Credentials>
  </AssumeRoleResult>
  <ResponseMetadata>
    <RequestId>00000000-0000-0000-0000-000000000000</RequestId>
  </ResponseMetadata>
</AssumeRoleResponse>`;

// What STS answers when AssumeRole arrives without a RoleArn.
const MISSING_ROLE_ARN_RESPONSE = `<ErrorResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/">
  <Error>
    <Type>Sender</Type>
    <Code>ValidationError</Code>
    <Message>1 validation error detected: Value null at 'roleArn' failed to satisfy constraint: Member must not be null</Message>
  </Error>
  <RequestId>00000000-0000-0000-0000-000000000000</RequestId>
</ErrorResponse>`;

// Every variable the default credential chain reads. Cleared so the only default
// credentials are the static keys set below.
const CHAIN_ENV_KEYS = [
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_PROFILE",
  "AWS_CONFIG_FILE",
  "AWS_SHARED_CREDENTIALS_FILE",
  "AWS_WEB_IDENTITY_TOKEN_FILE",
  "AWS_ROLE_ARN",
  "AWS_ROLE_SESSION_NAME",
  "AWS_ENDPOINT_URL",
  "AWS_ENDPOINT_URL_ECR",
  "AWS_ENDPOINT_URL_STS",
  "AWS_REGION",
  "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
  "AWS_CONTAINER_CREDENTIALS_FULL_URI",
  "AWS_EC2_METADATA_DISABLED",
];

type RecordedRequest = { authorization: string; target?: string; body: string };

describe("ECR client credentials", () => {
  const savedEnv = new Map<string, string | undefined>();
  const stsRequests: RecordedRequest[] = [];
  const ecrRequests: RecordedRequest[] = [];
  let server: Server;
  let dir: string;

  beforeAll(async () => {
    // One local endpoint stands in for both STS (form-encoded query protocol) and
    // ECR (JSON protocol, operation named in the x-amz-target header).
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        const recorded: RecordedRequest = {
          authorization: String(req.headers.authorization ?? ""),
          target: req.headers["x-amz-target"] as string | undefined,
          body,
        };

        if (!recorded.target) {
          stsRequests.push(recorded);
          const params = new URLSearchParams(body);
          if (params.get("Action") === "AssumeRole" && !params.get("RoleArn")) {
            res.writeHead(400, { "content-type": "text/xml" });
            res.end(MISSING_ROLE_ARN_RESPONSE);
            return;
          }
          res.writeHead(200, { "content-type": "text/xml" });
          res.end(ASSUME_ROLE_RESPONSE);
          return;
        }

        ecrRequests.push(recorded);
        if (recorded.target.endsWith(".DescribeRepositories")) {
          res.writeHead(200, { "content-type": "application/x-amz-json-1.1" });
          res.end(
            JSON.stringify({
              repositories: [
                {
                  repositoryName: `${NAMESPACE}/${PROJECT_REF}`,
                  registryId: "123456789012",
                  repositoryUri: `${REGISTRY_HOST}/${NAMESPACE}/${PROJECT_REF}`,
                  imageTagMutability: "IMMUTABLE_WITH_EXCLUSION",
                },
              ],
            })
          );
          return;
        }

        res.writeHead(400, { "content-type": "application/x-amz-json-1.1" });
        res.end(JSON.stringify({ __type: "UnknownOperationException" }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    dir = await mkdtemp(join(tmpdir(), "ecr-credentials-"));
    await writeFile(join(dir, "config"), "");
    await writeFile(join(dir, "credentials"), "");

    for (const key of CHAIN_ENV_KEYS) {
      savedEnv.set(key, process.env[key]);
      delete process.env[key];
    }

    process.env.AWS_CONFIG_FILE = join(dir, "config");
    process.env.AWS_SHARED_CREDENTIALS_FILE = join(dir, "credentials");
    process.env.AWS_EC2_METADATA_DISABLED = "true";
    process.env.AWS_ACCESS_KEY_ID = DEFAULT_ACCESS_KEY_ID;
    process.env.AWS_SECRET_ACCESS_KEY = "default-chain-secret";
    process.env.AWS_ENDPOINT_URL_ECR = endpoint;
    process.env.AWS_ENDPOINT_URL_STS = endpoint;
  });

  afterAll(async () => {
    for (const [key, value] of savedEnv) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }

    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    stsRequests.length = 0;
    ecrRequests.length = 0;
  });

  // Catches: a registry with no assume-role ARN configured still calling sts:AssumeRole
  // (with a null role, which STS rejects), so a deploy to ECR from a webapp that gets its
  // AWS credentials from the node or pod fails with "Failed to get deployment image ref".
  it("uses the default credential chain when no role is configured", async () => {
    const result = await getDeploymentImageRef({
      registry: {
        host: REGISTRY_HOST,
        namespace: NAMESPACE,
        ecrAssumeRoleArn: undefined,
        ecrAssumeRoleExternalId: undefined,
      },
      projectRef: PROJECT_REF,
      nextVersion: "20261118.1",
      environmentType: "PRODUCTION",
      deploymentShortCode: "abc123",
    });

    expect(result).toMatchObject({ isEcr: true, repoCreated: false });
    expect(stsRequests).toHaveLength(0);
    expect(ecrRequests.length).toBeGreaterThan(0);
    for (const request of ecrRequests) {
      expect(request.authorization).toContain(`Credential=${DEFAULT_ACCESS_KEY_ID}/`);
    }
  });

  it("assumes the configured role, with its external id, before calling ECR", async () => {
    const roleArn = "arn:aws:iam::123456789012:role/ecr-push";

    const result = await getDeploymentImageRef({
      registry: {
        host: REGISTRY_HOST,
        namespace: NAMESPACE,
        ecrAssumeRoleArn: roleArn,
        ecrAssumeRoleExternalId: "external-id-test",
      },
      projectRef: PROJECT_REF,
      nextVersion: "20261118.1",
      environmentType: "PRODUCTION",
      deploymentShortCode: "abc123",
    });

    expect(result).toMatchObject({ isEcr: true, repoCreated: false });
    expect(stsRequests).toHaveLength(1);
    const params = new URLSearchParams(stsRequests[0].body);
    expect(params.get("Action")).toBe("AssumeRole");
    expect(params.get("RoleArn")).toBe(roleArn);
    expect(params.get("ExternalId")).toBe("external-id-test");
    expect(ecrRequests.length).toBeGreaterThan(0);
    for (const request of ecrRequests) {
      expect(request.authorization).toContain(`Credential=${ASSUMED_ACCESS_KEY_ID}/`);
    }
  });
});
