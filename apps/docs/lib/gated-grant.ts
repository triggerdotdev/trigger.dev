import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { isDocsFlag, type DocsFlag } from "./gated-flags.ts";

// The grant the dashboard's `/resources/docs/me` gives a reader whose orgs have docs flags on:
// `<payload>.<signature>`, both base64url, the signature Ed25519 over the payload. The webapp signs
// it with DOCS_GRANT_PRIVATE_KEY (docsGrant in apps/webapp/app/services/docsReader.server.ts);
// /api/gated verifies it with DOCS_GRANT_PUBLIC_KEY, so the docs site can't mint one. Keys are
// base64 DER: PKCS#8 for the private key, SPKI for the public one.

export type GatedGrant = { userId: string; flags: DocsFlag[]; exp: number };

/** The grant's claims when its signature is good and it hasn't expired, else null. */
export function verifyGrant(
  token: string | null | undefined,
  publicKey: string | undefined,
  now = Date.now()
): GatedGrant | null {
  if (!token || !publicKey) return null;
  const [payload, signature, ...rest] = token.split(".");
  if (!payload || !signature || rest.length > 0) return null;
  try {
    const key = createPublicKey({
      key: Buffer.from(publicKey, "base64"),
      format: "der",
      type: "spki",
    });
    // Only Ed25519: another key type would let the signature mean something else.
    if (key.asymmetricKeyType !== "ed25519") return null;
    if (!verify(null, Buffer.from(payload), key, Buffer.from(signature, "base64url"))) return null;
  } catch {
    return null;
  }

  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  const c = claims as Partial<GatedGrant> | null;
  if (
    typeof c?.userId !== "string" ||
    typeof c.exp !== "number" ||
    !Array.isArray(c.flags) ||
    c.exp * 1000 <= now
  )
    return null;
  // A flag this build doesn't know grants nothing.
  return { userId: c.userId, exp: c.exp, flags: c.flags.filter(isDocsFlag) };
}

/** The grant a request carries as `Authorization: Bearer <grant>`. */
export const requestGrant = (request: Request) =>
  /^Bearer (\S+)$/.exec(request.headers.get("authorization") ?? "")?.[1];

/** A grant as the webapp makes one. For tests and the build's leak check. */
export function signGrant(claims: GatedGrant, privateKey: string) {
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const key = createPrivateKey({
    key: Buffer.from(privateKey, "base64"),
    format: "der",
    type: "pkcs8",
  });
  return `${payload}.${sign(null, Buffer.from(payload), key).toString("base64url")}`;
}
