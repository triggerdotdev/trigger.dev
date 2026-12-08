import type { LoaderFunctionArgs } from "@remix-run/server-runtime";
import { json } from "@remix-run/server-runtime";
import {
  authenticateApiRequestWithPersonalAccessToken,
  personalAccessTokenUnauthorizedResponse,
} from "~/services/personalAccessToken.server";
import { getNextCliNotification } from "~/services/platformNotifications.server";
import { unpaidInvoiceCliNotification } from "~/services/unpaidInvoiceNotification.server";

export async function loader({ request }: LoaderFunctionArgs) {
  const authenticationResult = await authenticateApiRequestWithPersonalAccessToken(request);

  if (!authenticationResult) {
    return personalAccessTokenUnauthorizedResponse(request);
  }

  const url = new URL(request.url);
  const projectRef = url.searchParams.get("projectRef") ?? undefined;
  const cliVersion = request.headers.get("x-trigger-cli-version")?.trim() || undefined;

  const unpaidInvoice = await unpaidInvoiceCliNotification({
    userId: authenticationResult.userId,
    projectRef,
  });
  if (unpaidInvoice) return json({ notification: unpaidInvoice });

  const notification = await getNextCliNotification({
    userId: authenticationResult.userId,
    projectRef,
    cliVersion,
  });

  return json({ notification });
}
