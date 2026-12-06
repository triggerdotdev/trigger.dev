import type { ActionFunctionArgs } from "@remix-run/server-runtime";
import { logger } from "~/services/logger.server";
import { reportComputeUsage } from "~/services/platform.v3.server";

export async function action({ request }: ActionFunctionArgs) {
  // Ensure this is a POST request
  if (request.method.toUpperCase() !== "POST") {
    return new Response("Method Not Allowed", { status: 405 });
  }

  try {
    const result = await reportComputeUsage(request);

    if (result === undefined) {
      return new Response(null, { status: 500 });
    }

    return result;
  } catch (e) {
    logger.error("Error reporting compute usage", { error: e });
    return new Response(null, { status: 500 });
  }
}
