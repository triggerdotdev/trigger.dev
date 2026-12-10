import { useFetcher, useRevalidator } from "@remix-run/react";
import { typedjson, useTypedLoaderData } from "remix-typedjson";
import { Button } from "~/components/primitives/Buttons";
import { Callout } from "~/components/primitives/Callout";
import { Paragraph } from "~/components/primitives/Paragraph";
import { env } from "~/env.server";
import { adminOriginForRequest } from "~/services/adminOrigin.server";
import { dashboardAction, dashboardLoader } from "~/services/routeBuilders/dashboardBuilder";
import { countEnvironmentsWithoutServerSigningKeys } from "~/services/serverSigningKeysBackfill.server";
import { requestUrl } from "~/utils/requestUrl.server";
import { adminWorker, SERVER_SIGNING_KEYS_BACKFILL_JOB_ID } from "~/v3/services/adminWorker.server";

type ActionResult = { success?: boolean; error?: string };

export const loader = dashboardLoader({ authorization: { requireSuper: true } }, async () => {
  const [remaining, job] = await Promise.all([
    countEnvironmentsWithoutServerSigningKeys(),
    adminWorker.getJob(SERVER_SIGNING_KEYS_BACKFILL_JOB_ID),
  ]);
  return typedjson(
    {
      remaining,
      running: job !== null,
      attempt: job?.attempt ?? 0,
      encryptionEnabled: env.ENVIRONMENT_ENCRYPTION_ENABLED,
    },
    { headers: { "Cache-Control": "no-store" } }
  );
});

export const action = dashboardAction(
  { authorization: { requireSuper: true } },
  async ({ request }) => {
    if (request.method !== "POST") {
      return typedjson(
        { error: "Method not allowed" },
        { status: 405, headers: { Allow: "POST" } }
      );
    }
    // SameSite cookies alone do not protect against other origins on the same site.
    const expectedOrigin = adminOriginForRequest(request) ?? requestUrl(request).origin;
    if (request.headers.get("Origin") !== expectedOrigin) {
      return typedjson({ error: "Invalid request origin" }, { status: 403 });
    }
    if (!env.ENVIRONMENT_ENCRYPTION_ENABLED) {
      return typedjson({ error: "Environment encryption is disabled" }, { status: 400 });
    }
    if (await adminWorker.getJob(SERVER_SIGNING_KEYS_BACKFILL_JOB_ID)) {
      return typedjson({ error: "A backfill is already running" }, { status: 409 });
    }
    await adminWorker.enqueue({
      job: "admin.backfillServerSigningKeys",
      payload: {},
      id: SERVER_SIGNING_KEYS_BACKFILL_JOB_ID,
    });
    return typedjson({ success: true });
  }
);

export default function AdminServerSigningKeysRoute() {
  const { remaining, running, attempt, encryptionEnabled } = useTypedLoaderData<typeof loader>();
  const revalidator = useRevalidator();
  const fetcher = useFetcher<ActionResult>();

  return (
    <main className="flex h-full flex-col gap-4 overflow-y-auto px-4 pb-4">
      <div className="flex items-center justify-between gap-4">
        <Paragraph className="text-text-bright">Server signing keys</Paragraph>
        <Button
          variant="tertiary/small"
          onClick={() => revalidator.revalidate()}
          disabled={revalidator.state !== "idle"}
        >
          Refresh
        </Button>
      </div>
      <Paragraph variant="small">
        Each environment's ES256 key pair for public JWTs and its waitpoint callback secret. New
        environments get keys when they're created. The backfill creates them for existing
        environments without any, 50 at a time. Branches use their parent's keys.
      </Paragraph>
      <Paragraph>
        {remaining.toLocaleString()} environment{remaining === 1 ? "" : "s"} without keys.
      </Paragraph>
      {!encryptionEnabled && (
        <Callout variant="warning">
          Environment encryption is disabled, so keys can't be created.
        </Callout>
      )}
      {running && (
        <Callout variant="info">
          {attempt > 0
            ? `Backfill running, retrying after a failed batch (attempt ${attempt + 1}). Check the logs.`
            : "Backfill running. Refresh to see progress."}
        </Callout>
      )}
      {fetcher.data?.error && <Callout variant="error">{fetcher.data.error}</Callout>}
      <fetcher.Form method="post">
        <Button
          type="submit"
          variant="primary/small"
          disabled={!encryptionEnabled || running || remaining === 0 || fetcher.state !== "idle"}
        >
          Run backfill
        </Button>
      </fetcher.Form>
    </main>
  );
}
