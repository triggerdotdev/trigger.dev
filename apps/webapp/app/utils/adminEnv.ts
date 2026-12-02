export type AdminEnv = "test" | "prod";

// Unknown or missing values fail safe to prod.
export function adminEnvFor(appEnv: string | undefined): AdminEnv {
  return appEnv === "test" ? "test" : "prod";
}

const ADMIN_ENV_LABEL: Record<AdminEnv, string> = { test: "TEST", prod: "PROD" };

export const ADMIN_ENV_FAVICON: Record<AdminEnv, string> = {
  test: "/favicon-admin-test.svg",
  prod: "/favicon-admin-prod.svg",
};

export function withAdminEnvPrefix(title: string, adminEnv: AdminEnv | undefined): string {
  return adminEnv ? `[${ADMIN_ENV_LABEL[adminEnv]}] ${title}` : title;
}
