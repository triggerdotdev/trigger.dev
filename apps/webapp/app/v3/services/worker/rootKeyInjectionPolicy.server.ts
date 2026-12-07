import type { PrismaClientOrTransaction } from "~/db.server";
import { FEATURE_FLAG, isPlainFlagObject } from "~/v3/featureFlags";
import { makeFlag } from "~/v3/featureFlags.server";

export function rootKeyInjectionSettingsEnabled(
  orgFlags: unknown,
  db?: PrismaClientOrTransaction
): Promise<boolean> {
  return makeFlag(db)({
    key: FEATURE_FLAG.rootKeyInjectionSettings,
    overrides: isPlainFlagObject(orgFlags) ? orgFlags : undefined,
    defaultValue: false,
  });
}

export function rootKeyInjectionDisabled(environment: {
  rootKeyInjectionDisabledAt: Date | null;
  parentEnvironment?: { rootKeyInjectionDisabledAt: Date | null } | null;
}) {
  return (environment.parentEnvironment ?? environment).rootKeyInjectionDisabledAt !== null;
}
