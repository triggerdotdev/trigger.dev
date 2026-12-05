import { buildJwtAbility } from "@trigger.dev/plugins";
import { generateJWT, validateJWT } from "@trigger.dev/core/v3/jwt";
import { decodeJwt } from "jose";
import { describe, expect, it } from "vitest";
import {
  boundaryErrorLogValue,
  checkAuth,
  everyResource,
  requestSourceApiKeyClaim,
  shouldRejectRestrictedKeyWithoutAuthorization,
  withQuarantinedPublicToken,
  withSourceApiKeyPublicToken,
} from "~/services/routeBuilders/apiBuilder.server";
import { sourceApiKeys } from "~/services/publicTokenSubject.server";
import { mintSessionToken } from "~/services/realtime/mintSessionToken.server";

describe("API boundary error logging", () => {
  it("redacts structurally recognized Drizzle query errors without changing them", () => {
    const query = "select * from secrets where token = $1";
    const params = ["secret-value"];
    const cause = { code: "23505", detail: "secret-detail" };
    const error = Object.assign(new Error(`Failed query: ${query}`), {
      query,
      params,
      cause,
    });
    error.stack = `Error: Failed query: ${query}\nsecret-stack`;

    expect(boundaryErrorLogValue(error)).toEqual({
      name: "DrizzleQueryError",
      message: "Database query failed",
      causeCode: "23505",
    });
    expect(error.message).toBe(`Failed query: ${query}`);
    expect(error.query).toBe(query);
    expect(error.params).toBe(params);
    expect(error.cause).toBe(cause);
  });

  it("omits non-scalar cause codes", () => {
    const error = Object.assign(new Error("Failed query: select 1"), {
      query: "select 1",
      params: [],
      cause: { code: { private: "value" } },
    });

    expect(boundaryErrorLogValue(error)).toEqual({
      name: "DrizzleQueryError",
      message: "Database query failed",
    });
  });
});

describe("restricted API key route authorization", () => {
  it("fails closed when a route has no authorization declaration", () => {
    expect(shouldRejectRestrictedKeyWithoutAuthorization(true, false)).toBe(true);
    expect(shouldRejectRestrictedKeyWithoutAuthorization(true, true)).toBe(false);
    expect(shouldRejectRestrictedKeyWithoutAuthorization(false, false)).toBe(false);
  });
});

describe("everyResource authorization", () => {
  it("requires an ID-scoped ability to match every requested resource", () => {
    const ability = buildJwtAbility(["read:tasks:task-a"]);

    expect(
      checkAuth(
        ability,
        "read",
        everyResource(
          [
            { type: "tasks", id: "task-a" },
            { type: "tasks", id: "task-b" },
          ],
          [{ type: "runs" }, { type: "tasks" }]
        )
      )
    ).toBe(false);
  });

  it("allows an ID-scoped ability when every requested resource matches", () => {
    const ability = buildJwtAbility(["read:tasks:task-a", "read:tasks:task-b"]);

    expect(
      checkAuth(
        ability,
        "read",
        everyResource(
          [
            { type: "tasks", id: "task-a" },
            { type: "tasks", id: "task-b" },
          ],
          [{ type: "runs" }, { type: "tasks" }]
        )
      )
    ).toBe(true);
  });

  it("preserves broad collection grants as an alternative", () => {
    const ability = buildJwtAbility(["read:runs"]);

    expect(
      checkAuth(
        ability,
        "read",
        everyResource(
          [
            { type: "tasks", id: "task-a" },
            { type: "tasks", id: "task-b" },
          ],
          [{ type: "runs" }, { type: "tasks" }]
        )
      )
    ).toBe(true);
  });
});

describe("public tokens in responses to quarantined keys", () => {
  const environment = { id: "env_1", apiKey: "tr_prod_new_signing_key" };
  const now = new Date("2026-12-04T12:00:00Z");
  const triggerResponse = async (expirationTime: number | string = "1h") =>
    new Response(JSON.stringify({ id: "run_1" }), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "x-trigger-jwt": await generateJWT({
          secretKey: environment.apiKey,
          payload: { pub: true, scopes: ["read:runs:run_1"] },
          expirationTime,
        }),
        "x-trigger-jwt-claims": "{}",
      },
    });
  const apiKey = (quarantineExpiresAt?: Date) => ({
    type: "apiKey" as const,
    apiKeyId: "key_1",
    restricted: true,
    organizationId: "org_1",
    ...(quarantineExpiresAt ? { quarantineExpiresAt } : {}),
  });

  // Catches: a quarantined key reading the runs it triggers through the token in the response,
  // and SDKs throwing after the trigger when the header is missing.
  it("swaps the token for one with no scopes that ends by the quarantine deadline", async () => {
    const deadline = new Date(Date.now() + 10 * 60 * 1000);
    const res = await withQuarantinedPublicToken(
      apiKey(deadline),
      environment,
      await triggerResponse()
    );

    const token = res.headers.get("x-trigger-jwt")!;
    const validated = await validateJWT(token, environment.apiKey);
    expect(validated.ok).toBe(true);
    const claims = decodeJwt(token);
    expect(claims.scopes).toEqual([]);
    expect(claims.exp).toBe(Math.floor(deadline.getTime() / 1000));
    expect(JSON.parse(res.headers.get("x-trigger-jwt-claims")!).scopes).toEqual([]);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/json");
    expect(await res.json()).toEqual({ id: "run_1" });
  });

  it("keeps the original expiry when it comes before the deadline", async () => {
    const original = Math.floor(now.getTime() / 1000) + 60;
    const res = await withQuarantinedPublicToken(
      apiKey(new Date(now.getTime() + 24 * 60 * 60 * 1000)),
      environment,
      await triggerResponse(original),
      now
    );
    expect(decodeJwt(res.headers.get("x-trigger-jwt")!).exp).toBe(original);
  });

  // Catches: the fix changing tokens that other keys rely on for realtime.
  it("keeps the token headers for other credentials", async () => {
    const user = { type: "user" as const, userId: "u", organizationId: "org_1" };
    for (const subject of [apiKey(), user, undefined]) {
      const response = await triggerResponse();
      const original = response.headers.get("x-trigger-jwt");
      const res = await withQuarantinedPublicToken(subject, environment, response);
      expect(res.headers.get("x-trigger-jwt")).toBe(original);
    }
  });
});

describe("public tokens in responses to scoped keys", () => {
  const environment = { id: "env_1", apiKey: "tr_prod_signing_key" };
  const request = (bearer = "tr_prod_sk_leaked") =>
    new Request("http://localhost/api/v1/tasks/t/trigger", {
      headers: { Authorization: `Bearer ${bearer}` },
    });
  const triggerResponse = async () =>
    new Response(JSON.stringify({ id: "run_1" }), {
      status: 200,
      headers: {
        "x-trigger-jwt": await generateJWT({
          secretKey: environment.apiKey,
          payload: { pub: true, scopes: ["read:runs:run_1"] },
          expirationTime: "1h",
        }),
      },
    });
  const apiKey = {
    type: "apiKey" as const,
    apiKeyId: "key_1",
    restricted: true,
    organizationId: "org_1",
  };

  // Catches: a token in a scoped key's trigger response outliving the key's revocation or
  // quarantine, since the root key that signs it isn't touched by the leak.
  it("names the key, keeping the scopes and expiry", async () => {
    const response = await triggerResponse();
    const original = decodeJwt(response.headers.get("x-trigger-jwt")!);
    const res = await withSourceApiKeyPublicToken(apiKey, request(), environment, response);

    const token = res.headers.get("x-trigger-jwt")!;
    expect((await validateJWT(token, environment.apiKey)).ok).toBe(true);
    const claims = decodeJwt(token);
    expect(sourceApiKeys.decode(claims.key as string)).toBe("key_1");
    expect(claims.scopes).toEqual(original.scopes);
    expect(claims.exp).toBe(original.exp);
    expect(await res.json()).toEqual({ id: "run_1" });
  });

  // Catches: a public token minted for a scoped key laundering the claim away by triggering.
  it("carries the key over from a public token that names it", async () => {
    const key = sourceApiKeys.encode("key_1");
    const bearer = await generateJWT({
      secretKey: environment.apiKey,
      payload: { pub: true, scopes: ["trigger:tasks"], key },
      expirationTime: "1h",
    });
    const subject = { type: "publicJWT" as const, environmentId: "env_1", organizationId: "org_1" };
    const res = await withSourceApiKeyPublicToken(
      subject,
      request(bearer),
      environment,
      await triggerResponse()
    );
    expect(decodeJwt(res.headers.get("x-trigger-jwt")!).key).toBe(key);
  });

  // Catches: a session token from a scoped key living on after the key is quarantined.
  it("names the key in a session token minted for it", async () => {
    const key = requestSourceApiKeyClaim(apiKey, request());
    const token = await mintSessionToken(
      environment as Parameters<typeof mintSessionToken>[0],
      "session_1",
      { sourceApiKey: key }
    );
    expect(sourceApiKeys.decode(decodeJwt(token).key as string)).toBe("key_1");
  });

  it("leaves other credentials' tokens alone", async () => {
    const user = { type: "user" as const, userId: "u", organizationId: "org_1" };
    for (const subject of [user, undefined]) {
      const response = await triggerResponse();
      const original = response.headers.get("x-trigger-jwt");
      const res = await withSourceApiKeyPublicToken(subject, request(), environment, response);
      expect(res.headers.get("x-trigger-jwt")).toBe(original);
    }
  });
});
