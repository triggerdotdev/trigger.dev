import type { JWTPayload } from "jose";

export type GenerateJWTOptions = {
  secretKey: string;
  payload: Record<string, any>;
  expirationTime?: number | Date | string;
  // Skip the `iat` claim. Combined with an absolute `expirationTime`, this makes the signed token a
  // pure function of its payload — the same claims mint byte-identical tokens. Off by default so
  // ordinary short-lived tokens keep their issued-at.
  omitIssuedAt?: boolean;
  audience?: string;
};

export const JWT_ALGORITHM = "HS256";
export const JWT_ISSUER = "https://id.trigger.dev";
export const JWT_AUDIENCE = "https://api.trigger.dev";

function decodeJWTPart(token: string, index: 0 | 1): unknown {
  const parts = token.split(".");
  const encodedPayload = parts[index];
  if (parts.length !== 3 || !encodedPayload) return;

  try {
    const base64 = encodedPayload
      .replace(/-/g, "+")
      .replace(/_/g, "/")
      .padEnd(Math.ceil(encodedPayload.length / 4) * 4, "=");
    const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return;
  }
}

function decodeJWTPayload(token: string): unknown {
  return decodeJWTPart(token, 1);
}

/** The unverified `alg` and `kid` headers. */
export function extractJWTHeader(token: string): { alg?: string; kid?: string } {
  const header = decodeJWTPart(token, 0);
  if (header === null || typeof header !== "object") return {};
  const { alg, kid } = header as Record<string, unknown>;
  return {
    alg: typeof alg === "string" ? alg : undefined,
    kid: typeof kid === "string" ? kid : undefined,
  };
}

export function isPublicJWT(token: string): boolean {
  const payload = decodeJWTPayload(token);
  return (
    payload !== null && typeof payload === "object" && "pub" in payload && payload.pub === true
  );
}

export function extractJWTSub(token: string): string | undefined {
  const payload = decodeJWTPayload(token);
  return payload !== null &&
    typeof payload === "object" &&
    "sub" in payload &&
    typeof payload.sub === "string"
    ? payload.sub
    : undefined;
}

export async function generateJWT(options: GenerateJWTOptions): Promise<string> {
  const { SignJWT } = await import("jose");

  const secret = new TextEncoder().encode(options.secretKey);

  const jwt = new SignJWT(options.payload)
    .setIssuer(JWT_ISSUER)
    .setAudience(options.audience ?? JWT_AUDIENCE)
    .setProtectedHeader({ alg: JWT_ALGORITHM })
    .setExpirationTime(options.expirationTime ?? "15m");

  if (!options.omitIssuedAt) {
    jwt.setIssuedAt();
  }

  return jwt.sign(secret);
}

export type ValidationResult =
  | {
      ok: true;
      payload: JWTPayload;
    }
  | {
      ok: false;
      error: string;
      code: string;
    };

/** Imports a public ES256 JWK for `validateES256JWT`. */
export async function importES256PublicKey(jwk: Record<string, unknown>): Promise<unknown> {
  const { importJWK } = await import("jose");
  return importJWK(jwk, "ES256");
}

/** Verifies an ES256-signed JWT against a key from `importES256PublicKey`. */
export async function validateES256JWT(token: string, key: unknown): Promise<ValidationResult> {
  const { jwtVerify } = await import("jose");
  return verifyWith(async () => {
    const { payload } = await jwtVerify(token, key as Parameters<typeof jwtVerify>[1], {
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
      algorithms: ["ES256"],
    });
    return payload;
  });
}

async function verifyWith(verify: () => Promise<JWTPayload>): Promise<ValidationResult> {
  const { errors } = await import("jose");
  try {
    return { ok: true, payload: await verify() };
  } catch (error) {
    if (error instanceof errors.JOSEError) {
      return { ok: false, error: error.message, code: error.code };
    }
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Unknown error",
      code: "ERR_UNKNOWN",
    };
  }
}

export async function validateJWT(
  token: string,
  apiKey: string,
  audience: string = JWT_AUDIENCE
): Promise<ValidationResult> {
  // jose skips the audience check for a falsy value.
  if (!audience) throw new Error("validateJWT: audience must not be empty");

  const { jwtVerify, errors } = await import("jose");

  const secret = new TextEncoder().encode(apiKey);

  try {
    const { payload } = await jwtVerify(token, secret, {
      issuer: JWT_ISSUER,
      audience,
      algorithms: [JWT_ALGORITHM],
    });

    return { ok: true, payload };
  } catch (error) {
    if (error instanceof errors.JOSEError) {
      return {
        ok: false,
        error: error.message,
        code: error.code,
      };
    } else {
      return {
        ok: false,
        error: error instanceof Error ? error.message : "Unknown error",
        code: "ERR_UNKNOWN",
      };
    }
  }
}
