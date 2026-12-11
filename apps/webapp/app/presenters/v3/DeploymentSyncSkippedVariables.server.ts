import type { PrismaClientOrTransaction } from "~/db.server";

export async function deploymentSyncSkippedVariables(
  db: PrismaClientOrTransaction,
  { deploymentId, canRead }: { deploymentId: string; canRead: () => Promise<boolean> }
): Promise<string[] | null> {
  const deployment = await db.workerDeployment.findFirst({
    where: { id: deploymentId },
    select: { syncSkippedEnvVars: true },
  });
  const names = deployment?.syncSkippedEnvVars ?? [];
  if (names.length === 0 || !(await canRead())) {
    return null;
  }
  return names;
}
