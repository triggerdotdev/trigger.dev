import type { ActionFunctionArgs } from "@remix-run/server-runtime";
import { oauthAvailability } from "~/services/oauth/availability.server";
import { registerAction } from "~/services/oauth/registerRoute.server";

export const action = (args: ActionFunctionArgs) => registerAction(args, oauthAvailability);
