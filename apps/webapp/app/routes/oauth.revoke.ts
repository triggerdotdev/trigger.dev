import type { ActionFunctionArgs } from "@remix-run/server-runtime";
import { oauthAvailability } from "~/services/oauth/availability.server";
import { revokeAction } from "~/services/oauth/revokeRoute.server";

export const action = (args: ActionFunctionArgs) => revokeAction(args, oauthAvailability);
