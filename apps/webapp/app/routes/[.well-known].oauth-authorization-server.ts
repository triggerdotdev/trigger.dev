import { oauthAvailability } from "~/services/oauth/availability.server";
import { metadataLoader } from "~/services/oauth/metadataRoute.server";

export const loader = () => metadataLoader(oauthAvailability);
