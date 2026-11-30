import { json, type ActionFunctionArgs } from "@remix-run/server-runtime";
import { timingSafeEqual } from "node:crypto";
import { env } from "~/env.server";
import { logger } from "~/services/logger.server";
import type { IngestForwardResult } from "~/v3/buffer/bufferForward.server";
import { BufferResponseError } from "~/v3/buffer/bufferStore.server";
import {
  BUFFER_INGEST_SECRET_HEADER,
  type IncomingBufferItem,
  IngestForwardBody,
  ingestBufferedItems,
} from "~/v3/buffer/bufferTrigger.server";
import { ServiceValidationError } from "~/v3/services/common.server";

/**
 * API servers forward already-authenticated buffered items here, the items of several requests at
 * once; only the ingest service stores them. Each request gets its own result.
 */
export async function action({ request }: ActionFunctionArgs) {
  if (env.BUFFERED_TASKS_ROLE !== "ingest" || !env.BUFFERED_TASKS_INGEST_SECRET) {
    return new Response("Not Found", { status: 404 });
  }

  const given = Buffer.from(request.headers.get(BUFFER_INGEST_SECRET_HEADER) ?? "");
  const expected = Buffer.from(env.BUFFERED_TASKS_INGEST_SECRET);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return new Response("Unauthorized", { status: 401 });
  }

  const parsed = IngestForwardBody.safeParse(await request.json().catch(() => undefined));
  if (!parsed.success) {
    return json({ error: "Invalid buffered items" }, { status: 400 });
  }

  const results = await Promise.all(parsed.data.requests.map(({ items }) => ingestOne(items)));
  return json({ results });
}

async function ingestOne(items: IncomingBufferItem[]): Promise<IngestForwardResult> {
  try {
    await ingestBufferedItems(items);
    return { status: 202 };
  } catch (error) {
    if (error instanceof BufferResponseError) {
      return { status: error.status ?? 503, error: error.message, headers: error.headers };
    }
    if (error instanceof ServiceValidationError) {
      return { status: error.status ?? 500, error: error.message };
    }
    logger.error("Buffer ingest failed", { error });
    return { status: 503, error: "Buffered trigger could not be stored" };
  }
}
