import type { LoaderFunctionArgs } from "@remix-run/server-runtime";
import { oauthAvailability } from "~/services/oauth/availability.server";
import { authorizeLoader } from "~/services/oauth/authorizeRoute.server";

export const loader = (args: LoaderFunctionArgs) => authorizeLoader(args, oauthAvailability);
