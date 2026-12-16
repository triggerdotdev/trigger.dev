import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import { AwsClient } from "aws4fetch";
import { env } from "~/env.server";

const region = env.AI_GATEWAY_BEDROCK_REGION;
const sts = new STSClient({ region });
const refreshWindowMs = 5 * 60_000;

async function assumeRole(roleArn: string) {
  const { Credentials } = await sts.send(
    new AssumeRoleCommand({ RoleArn: roleArn, RoleSessionName: "ai-gateway" })
  );
  if (
    !Credentials?.AccessKeyId ||
    !Credentials.SecretAccessKey ||
    !Credentials.SessionToken ||
    !Credentials.Expiration
  ) {
    throw new Error("STS returned incomplete credentials");
  }
  return {
    accessKeyId: Credentials.AccessKeyId,
    secretAccessKey: Credentials.SecretAccessKey,
    sessionToken: Credentials.SessionToken,
    expiration: Credentials.Expiration,
  };
}

let cached: Awaited<ReturnType<typeof assumeRole>> | undefined;
let refreshing: ReturnType<typeof assumeRole> | undefined;

async function credentials() {
  const roleArn = env.AI_GATEWAY_BEDROCK_ROLE_ARN;
  if (!roleArn) return sts.config.credentials();
  if (cached && cached.expiration.getTime() - Date.now() > refreshWindowMs) return cached;
  refreshing ??= assumeRole(roleArn)
    .then((value) => (cached = value))
    .finally(() => {
      refreshing = undefined;
    });
  return refreshing;
}

export async function invokeBedrock(body: Record<string, unknown>, signal: AbortSignal) {
  const signer = new AwsClient({ ...(await credentials()), region, service: "bedrock" });
  const request = await signer.sign(
    `https://bedrock-runtime.${region}.amazonaws.com/openai/v1/chat/completions`,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
  );
  return fetch(request, { signal, redirect: "error" });
}
