import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { type AddressInfo } from "node:net";
import { onTestFinished } from "vitest";

// Made-up keys: the STS call signs with BASE, the ECR calls must sign with the read role's.
export const BASE = { accessKeyId: "AKIABASEEXAMPLE", secretAccessKey: "base-secret" };
export const READ_ROLE_KEY = "ASIAREADROLEEXAMPLE";
export const READ_ROLE_TOKEN = "read-role-session-token";

export type Entry = {
  imageId?: { imageDigest?: string; imageTag?: string };
  imageManifest?: string;
  imageManifestMediaType?: string;
};
type Call = {
  operation: string;
  input: Record<string, unknown>;
  /** The access key the request was signed with. */
  signedBy: string;
  sessionToken?: string;
};

const assumeRoleResponse = (
  expiration: string
) => `<AssumeRoleResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/">
  <AssumeRoleResult>
    <Credentials>
      <AccessKeyId>${READ_ROLE_KEY}</AccessKeyId>
      <SecretAccessKey>read-role-secret</SecretAccessKey>
      <SessionToken>${READ_ROLE_TOKEN}</SessionToken>
      <Expiration>${expiration}</Expiration>
    </Credentials>
    <AssumedRoleUser>
      <AssumedRoleId>AROAEXAMPLE:dc</AssumedRoleId>
      <Arn>arn:aws:sts::123456789012:assumed-role/deployment-checks-ecr-read-test/dc</Arn>
    </AssumedRoleUser>
  </AssumeRoleResult>
  <ResponseMetadata><RequestId>req-1</RequestId></ResponseMetadata>
</AssumeRoleResponse>`;

const ACCESS_DENIED = `<ErrorResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/">
  <Error><Type>Sender</Type><Code>AccessDenied</Code><Message>not authorized</Message></Error>
  <RequestId>req-1</RequestId>
</ErrorResponse>`;

/**
 * A local endpoint for the real STS and ECR clients: it answers STS in its query/XML protocol and
 * ECR in its JSON 1.1 protocol, with the answers the test asks for, and records each request and
 * who signed it. Requests it holds (`hang` every time, `hangOnce` the first time) are recorded in
 * `cut` when the client gives up on them.
 */
export async function startAws({
  entries = [],
  url = (digest: string) => ({
    layerDigest: digest,
    downloadUrl: `https://layers.s3.us-east-1.amazonaws.com/${digest}?X-Amz-Signature=s`,
  }),
  failures = [],
  ecrError,
  ecrErrorOn,
  stsDenied = false,
  hang,
  hangOnce,
  stallBodyOnce,
  trickleOnce,
  expiration = "2099-01-01T00:00:00Z",
}: {
  entries?: Entry[];
  failures?: Array<{ failureCode: string }>;
  url?: (digest: string) => { layerDigest?: string; downloadUrl?: string };
  ecrError?: string;
  /** An ECR error for the nth BatchGetImage only (from 1). */
  ecrErrorOn?: { nth: number; code: string };
  stsDenied?: boolean;
  hang?: "AssumeRole" | "BatchGetImage";
  hangOnce?: "AssumeRole" | "BatchGetImage";
  /** The first such request gets its response started, then nothing more. */
  stallBodyOnce?: "AssumeRole" | "BatchGetImage";
  /** The first such request gets its response started, then a byte every 100 ms, never ending. */
  trickleOnce?: "AssumeRole" | "BatchGetImage";
  /** When the read role's credentials expire. */
  expiration?: string;
} = {}) {
  const calls: Call[] = [];
  const cut: string[] = [];
  let heldOnce = false;
  let stalledOnce = false;
  let trickledOnce = false;
  let batchGets = 0;

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    const signedBy =
      /Credential=([^/]+)\//.exec(String(req.headers.authorization ?? ""))?.[1] ?? "";
    const sessionToken = req.headers["x-amz-security-token"] as string | undefined;
    const target = String(req.headers["x-amz-target"] ?? "");
    const operation = target ? (target.split(".").pop() ?? "") : "AssumeRole";
    const input: Record<string, unknown> = target
      ? (JSON.parse(body || "{}") as Record<string, unknown>)
      : Object.fromEntries(new URLSearchParams(body));
    calls.push({ operation, input, signedBy, ...(sessionToken ? { sessionToken } : {}) });

    if (operation === stallBodyOnce && !stalledOnce) {
      stalledOnce = true;
      res.writeHead(200, { "content-type": target ? "application/x-amz-json-1.1" : "text/xml" });
      res.write(target ? "{" : "<");
      res.on("close", () => cut.push(operation));
      return;
    }
    if (operation === trickleOnce && !trickledOnce) {
      trickledOnce = true;
      res.writeHead(200, { "content-type": target ? "application/x-amz-json-1.1" : "text/xml" });
      const drip = setInterval(() => res.write(" "), 100);
      res.on("close", () => {
        clearInterval(drip);
        cut.push(operation);
      });
      return;
    }
    if (operation === hang || (operation === hangOnce && !heldOnce)) {
      heldOnce ||= operation === hangOnce;
      res.on("close", () => cut.push(operation));
      return;
    }
    if (operation === "AssumeRole") {
      res.writeHead(stsDenied ? 403 : 200, { "content-type": "text/xml" });
      res.end(stsDenied ? ACCESS_DENIED : assumeRoleResponse(expiration));
      return;
    }
    const json = (status: number, value: unknown) => {
      res.writeHead(status, { "content-type": "application/x-amz-json-1.1" });
      res.end(JSON.stringify(value));
    };
    if (operation === "BatchGetImage") {
      if (ecrError) return json(400, { __type: ecrError, message: "made up" });
      batchGets += 1;
      if (ecrErrorOn?.nth === batchGets) {
        return json(400, { __type: ecrErrorOn.code, message: "made up" });
      }
      return json(200, { images: entries, failures });
    }
    if (operation === "GetDownloadUrlForLayer") {
      return json(200, url(String(input.layerDigest ?? "")));
    }
    json(400, { __type: "UnknownOperationException", message: operation });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })
  );
  const { port } = server.address() as AddressInfo;
  return {
    // A path unique to this server: clients cached by endpoint never carry over to another test,
    // even when a later server gets the same port.
    aws: { endpoint: `http://127.0.0.1:${port}/${randomUUID()}`, credentials: BASE },
    calls,
    ecrCalls: () => calls.filter((call) => call.operation !== "AssumeRole"),
    cut,
  };
}

export type Aws = Awaited<ReturnType<typeof startAws>>["aws"];
