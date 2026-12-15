import type { PrismaClientOrTransaction, PrismaReplicaClient } from "~/db.server";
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

type KeyEnvironment = { apiKey: string | null; rootKeyInjectionDisabledAt: Date | null };

export function rootKeyInjectionDisabled(
  environment: KeyEnvironment & {
    project: { rootKeyInjectionDisabledAt: Date | null };
    parentEnvironment?: KeyEnvironment | null;
  }
) {
  const root = environment.parentEnvironment ?? environment;
  return (
    root.apiKey === null ||
    environment.project.rootKeyInjectionDisabledAt !== null ||
    root.rootKeyInjectionDisabledAt !== null
  );
}

/** For callers holding only an authenticated environment. Child environments use their root's setting. */
export async function findRootKeyInjectionDisabled(
  reader: PrismaClientOrTransaction | PrismaReplicaClient,
  environment: { id: string; parentEnvironmentId: string | null }
): Promise<boolean> {
  const root = await reader.runtimeEnvironment.findUniqueOrThrow({
    where: { id: environment.parentEnvironmentId ?? environment.id },
    select: {
      apiKey: true,
      rootKeyInjectionDisabledAt: true,
      project: { select: { rootKeyInjectionDisabledAt: true } },
    },
  });
  return rootKeyInjectionDisabled(root);
}
