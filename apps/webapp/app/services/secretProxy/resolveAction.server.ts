import { json } from "@remix-run/server-runtime";
import { getMeter } from "@internal/tracing";
import { singleton } from "~/utils/singleton";
import {
  SecretProxyDeniedError,
  type SecretProxyResolveAudit,
  type SecretProxyService,
  SECRET_PROXY_MAX_REQUEST_BYTES,
} from "./service.server";
import { z } from "zod";
import { logger } from "../logger.server";
import { recordSecretProxyFailure, type SecretProxyFailureReason } from "./telemetry.server";
import { WorkloadIdentityUnavailableError } from "../workloadIdentity.server";

const headers = { "Cache-Control": "no-store", Pragma: "no-cache" };
const resolutionDuration = singleton("secretProxyResolutionDuration", () =>
  getMeter("secret-proxy").createHistogram("secret_proxy.resolve.duration_ms", {
    description: "Secret proxy resolution duration by outcome",
    unit: "ms",
  })
);
const stepDuration = singleton("secretProxyResolveStepDuration", () =>
  getMeter("secret-proxy").createHistogram("secret_proxy.resolve.step.duration_ms", {
    description: "Secret proxy resolution time by step and caller issuer host",
    unit: "ms",
  })
);

async function boundedJson(request: Request) {
  if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") {
    throw new Response("Expected JSON", { status: 415, headers });
  }
  const reader = request.body?.getReader();
  if (!reader) throw new Response("Missing body", { status: 400, headers });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > SECRET_PROXY_MAX_REQUEST_BYTES) {
        await reader.cancel();
        throw new Response("Request too large", { status: 413, headers });
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally {
    reader.releaseLock();
  }
}

export async function resolveSecretProxyRequest(service: SecretProxyService, request: Request) {
  const startedAt = performance.now();
  const decision: Decision = { audit: {} };
  const response = await resolveRequest(service, request, decision);
  const fields = {
    status: response.status,
    outcome:
      response.status === 200 ? "resolved" : response.status >= 500 ? "unavailable" : "denied",
    durationMs: performance.now() - startedAt,
  };
  resolutionDuration.record(fields.durationMs, { status: fields.status, outcome: fields.outcome });
  // One line per decision. Never attach input, tokens, handles, values, or caught errors here.
  const line = {
    ...fields,
    ...decision.audit,
    reason: decision.reason,
    scope: decision.scope,
    deniedSelections: decision.deniedSelections,
  };
  if (response.status >= 500) logger.warn("Secret proxy resolution", line);
  else logger.info("Secret proxy resolution", line);
  return response;
}

type Decision = {
  audit: SecretProxyResolveAudit;
  reason?: SecretProxyFailureReason;
  scope?: "run" | "selection";
  /** How many (handle, hostname) pairs were refused; the pairs themselves are not logged. */
  deniedSelections?: number;
};

function failure(
  decision: Decision,
  reason: SecretProxyFailureReason,
  error: string,
  status: number,
  details?: Record<string, unknown>
) {
  decision.reason = reason;
  recordSecretProxyFailure("resolve", reason);
  return json({ error, ...details }, { status, headers });
}

async function resolveRequest(service: SecretProxyService, request: Request, decision: Decision) {
  // The relay's own credential: a workload identity token, or the shared service token. Only a
  // rejected relay credential is a 401; the relay treats it as transient, never as a run denial.
  const serviceBearer = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
  const step = { issuer_host: service.callerIssuerHost(serviceBearer) };
  // Check the internal service credential before reading the body or examining a run token.
  let startedAt = performance.now();
  try {
    if (!(await service.serviceAuthenticated(serviceBearer))) {
      return failure(decision, "service_auth", "Unauthorized service", 401);
    }
  } catch (error) {
    if (error instanceof WorkloadIdentityUnavailableError) {
      logger.warn("Secret proxy service authentication unavailable", { error: error.message });
      return failure(decision, "dependency", "Service authentication unavailable", 503);
    }
    throw error;
  } finally {
    stepDuration.record(performance.now() - startedAt, { ...step, step: "service_auth" });
  }
  startedAt = performance.now();
  try {
    return await resolveAuthenticated(service, request, decision);
  } finally {
    stepDuration.record(performance.now() - startedAt, { ...step, step: "resolve" });
  }
}

async function resolveAuthenticated(
  service: SecretProxyService,
  request: Request,
  decision: Decision
) {
  if (request.method !== "POST") return failure(decision, "policy", "Method not allowed", 405);
  const runToken = request.headers.get("x-trigger-run-token");
  if (!runToken) return failure(decision, "token", "Invalid run token", 403);
  try {
    const body = await boundedJson(request);
    const result = await service.resolve(runToken, body, decision.audit);
    return json(result, { headers });
  } catch (error) {
    if (error instanceof Response) {
      decision.reason = error.status === 413 ? "limit" : "policy";
      recordSecretProxyFailure("resolve", decision.reason);
      return error;
    }
    if (error instanceof SyntaxError || error instanceof z.ZodError) {
      return failure(decision, "policy", "Invalid request or policy", 400);
    }
    if (error instanceof SecretProxyDeniedError) {
      // "selection": the run is valid and only the listed selections are refused. Any other
      // 403, including from resolvers without a scope, denies the whole run.
      decision.scope = error.selections ? "selection" : "run";
      decision.deniedSelections = error.selections?.length;
      return failure(
        decision,
        error.reason,
        "Resolution denied",
        403,
        error.selections ? { scope: "selection", selections: error.selections } : { scope: "run" }
      );
    }
    return failure(decision, "dependency", "Secret resolution unavailable", 503);
  }
}
