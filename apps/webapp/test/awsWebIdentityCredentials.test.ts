import { S3Client } from "@aws-sdk/client-s3";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const STS_RESPONSE = `<AssumeRoleWithWebIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/">
  <AssumeRoleWithWebIdentityResult>
    <SubjectFromWebIdentityToken>system:serviceaccount:trigger:webapp</SubjectFromWebIdentityToken>
    <Audience>sts.amazonaws.com</Audience>
    <AssumedRoleUser>
      <Arn>arn:aws:sts::123456789012:assumed-role/webapp/web-identity-test</Arn>
      <AssumedRoleId>AROAEXAMPLEROLEID:web-identity-test</AssumedRoleId>
    </AssumedRoleUser>
    <Credentials>
      <AccessKeyId>ASIAWEBIDENTITYTEST</AccessKeyId>
      <SecretAccessKey>web-identity-secret</SecretAccessKey>
      <SessionToken>web-identity-session-token</SessionToken>
      <Expiration>2099-01-01T00:00:00Z</Expiration>
    </Credentials>
    <Provider>arn:aws:iam::123456789012:oidc-provider/oidc.example.com</Provider>
  </AssumeRoleWithWebIdentityResult>
  <ResponseMetadata>
    <RequestId>00000000-0000-0000-0000-000000000000</RequestId>
  </ResponseMetadata>
</AssumeRoleWithWebIdentityResponse>`;

// Every variable the default credential chain reads before (or while) it reaches the
// web identity provider. Cleared so the chain can only succeed through the token file.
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
  "AWS_ENDPOINT_URL_STS",
  "AWS_REGION",
  "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
  "AWS_CONTAINER_CREDENTIALS_FULL_URI",
  "AWS_EC2_METADATA_DISABLED",
];

describe("web identity credentials through the default AWS credential chain", () => {
  const savedEnv = new Map<string, string | undefined>();
  const stsRequests: string[] = [];
  let server: Server;
  let dir: string;

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        stsRequests.push(body);
        res.writeHead(200, { "content-type": "text/xml" });
        res.end(STS_RESPONSE);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    dir = await mkdtemp(join(tmpdir(), "web-identity-"));
    await writeFile(join(dir, "token"), "web-identity-token");
    await writeFile(join(dir, "config"), "");
    await writeFile(join(dir, "credentials"), "");

    for (const key of CHAIN_ENV_KEYS) {
      savedEnv.set(key, process.env[key]);
      delete process.env[key];
    }

    process.env.AWS_CONFIG_FILE = join(dir, "config");
    process.env.AWS_SHARED_CREDENTIALS_FILE = join(dir, "credentials");
    process.env.AWS_EC2_METADATA_DISABLED = "true";
    process.env.AWS_REGION = "us-east-1";
    process.env.AWS_WEB_IDENTITY_TOKEN_FILE = join(dir, "token");
    process.env.AWS_ROLE_ARN = "arn:aws:iam::123456789012:role/webapp";
    process.env.AWS_ENDPOINT_URL_STS = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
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

  // Catches: a fast-xml-parser version that rejects the entities the AWS SDK's XML parser
  // registers, which fails every XML response from AWS, so a client that gets its
  // credentials from a web identity token file (IAM roles for service accounts) never
  // resolves any.
  it("resolves credentials from an AssumeRoleWithWebIdentity XML response", async () => {
    // The same client and credential mode the object store uses when no access key is set.
    const client = new S3Client({ region: "us-east-1" });

    const credentials = await client.config.credentials();

    expect(credentials).toMatchObject({
      accessKeyId: "ASIAWEBIDENTITYTEST",
      secretAccessKey: "web-identity-secret",
      sessionToken: "web-identity-session-token",
    });
    expect(stsRequests).toHaveLength(1);
    expect(stsRequests[0]).toContain("Action=AssumeRoleWithWebIdentity");
  });
});
