import { type ActionFunctionArgs, json } from "@remix-run/server-runtime";
import { ReportBuildEnvironmentVariablesRequestBody } from "@trigger.dev/core/v3";
import { z } from "zod";
import { prisma } from "~/db.server";
import { env } from "~/env.server";
import { authenticateApiKeyWithScope } from "~/services/apiAuth.server";
import { logger } from "~/services/logger.server";
import { discardBody, readBodyWithCap } from "~/utils/readBodyWithCap.server";
import {
  BUILD_ENV_VAR_REPORT_MAX_BODY_BYTES,
  recordBuildEnvVarReport,
} from "~/v3/environmentVariables/buildEnvVarReport.server";

const ParamsSchema = z.object({ deploymentId: z.string() });

export async function action({ request, params }: ActionFunctionArgs) {
  if (request.method.toUpperCase() !== "POST") {
    return json({ error: "Method Not Allowed" }, { status: 405 });
  }
  const parsedParams = ParamsSchema.safeParse(params);
  if (!parsedParams.success) return json({ error: "Invalid params" }, { status: 400 });

  try {
    const authResult = await authenticateApiKeyWithScope(request, {
      action: "write",
      resource: { type: "deployments" },
    });
    if (!authResult.ok) {
      return json({ error: authResult.error }, { status: authResult.status });
    }

    const tooLarge = () =>
      json(
        { error: `Request body is over ${BUILD_ENV_VAR_REPORT_MAX_BODY_BYTES} bytes` },
        { status: 413 }
      );
    const ingressLimitBytes = env.INGRESS_BODY_SIZE_LIMIT_MB * 1024 * 1024;
    const contentLength = Number(request.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > BUILD_ENV_VAR_REPORT_MAX_BODY_BYTES) {
      discardBody(request, ingressLimitBytes);
      return tooLarge();
    }
    const raw = await readBodyWithCap(request, BUILD_ENV_VAR_REPORT_MAX_BODY_BYTES, {
      discardExcessUpTo: ingressLimitBytes,
    });
    if (raw === null) return tooLarge();
    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder().decode(raw));
    } catch {
      return json({ error: "Request body is not valid JSON" }, { status: 400 });
    }
    const report = ReportBuildEnvironmentVariablesRequestBody.safeParse(body);
    if (!report.success) {
      return json(
        {
          error: "Invalid request body",
          issues: report.error.issues.map(({ path, message }) => ({ path, message })),
        },
        { status: 400 }
      );
    }

    const found = await recordBuildEnvVarReport(prisma, {
      environment: authResult.authentication.environment,
      deploymentId: parsedParams.data.deploymentId,
      report: report.data,
    });
    if (!found) return json({ error: "Deployment not found" }, { status: 404 });
    return json({ success: true });
  } catch (error) {
    if (error instanceof Response) throw error;
    logger.error("Failed to record build env var report", { error });
    return json({ error: "Internal Server Error" }, { status: 500 });
  }
}
