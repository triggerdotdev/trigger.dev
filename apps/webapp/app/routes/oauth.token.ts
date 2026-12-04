import type { ActionFunctionArgs } from "@remix-run/server-runtime";
import { oauthAvailability } from "~/services/oauth/availability.server";
import { tokenAction } from "~/services/oauth/tokenRoute.server";

export const action = (args: ActionFunctionArgs) => tokenAction(args, oauthAvailability);
