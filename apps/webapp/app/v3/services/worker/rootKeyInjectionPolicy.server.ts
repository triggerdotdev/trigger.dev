import type {
  PrismaClientOrTransaction,
  PrismaReplicaClient,
  PrismaTransactionClient,
} from "~/db.server";
import { env } from "~/env.server";

export function rootlessExecutionConfigured() {
  return Boolean(env.RUN_TOKEN_ISSUER_URL && env.ENVIRONMENT_ENCRYPTION_ENABLED);
}

/** Serialize legacy key provisioning with deletion of the parent or Production root. */
export async function lockRootForProvisioning(tx: PrismaTransactionClient, id: string) {
  const [row] = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "RuntimeEnvironment" WHERE "id" = ${id} AND "apiKey" IS NOT NULL FOR SHARE
  `;
  if (!row) throw new Error("The root key was deleted during provisioning. Please retry.");
}

type KeyEnvironment = { apiKey: string | null; rootKeyInjectionDisabledAt: Date | null };

export function rootKeyInjectionDisabled(
  environment: KeyEnvironment & {
    project: { rootKeyInjectionDisabledAt: Date | null };
    parentEnvironment?: KeyEnvironment | null;
  }
) {
  const root = environment.parentEnvironment ?? environment;
  // Keep honoring the old opt-outs for environments that still have a root.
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
