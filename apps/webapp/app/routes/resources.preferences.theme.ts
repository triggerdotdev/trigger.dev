import { json, type ActionFunctionArgs } from "@remix-run/node";
import { updateThemePreference } from "~/services/dashboardPreferences.server";
import { requireUser } from "~/services/session.server";
import { ThemePreference } from "~/utils/themePreference";

export async function action({ request }: ActionFunctionArgs) {
  const user = await requireUser(request);

  // Skipped while impersonating so staff browsing can't change the customer's saved settings.
  if (user.isImpersonating) {
    return json({ success: true });
  }

  const formData = await request.formData();
  // Strict, not normalized: an unknown value must fail rather than reset.
  const theme = ThemePreference.safeParse(formData.get("theme"));
  if (!theme.success) {
    return json({ success: false, error: "Invalid theme" }, { status: 400 });
  }

  await updateThemePreference({ user, theme: theme.data });

  return json({ success: true });
}
