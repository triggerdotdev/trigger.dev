import type { RuntimeEnvironmentType } from "@trigger.dev/database";
import { boundedIn, prisma } from "~/db.server";
import { findCurrentWorkerVersion } from "~/v3/models/workerDeployment.server";
import { fenceUntrusted } from "../gate/fence.server";
import type { startReadBudget } from "./readBudget.server";

type Read = ReturnType<typeof startReadBudget>["read"];
type Item = { taskId: string; options?: { lockToVersion?: string } };

const TASK_ID_LIKE = /^[A-Za-z0-9][\w.:/-]{0,127}$/;

export const namedTask = (taskId: string) =>
  TASK_ID_LIKE.test(taskId) ? taskId : fenceUntrusted(taskId, "task-id");

export async function checkTaskVersions(
  environment: { id: string; type: RuntimeEnvironmentType },
  environmentName: string,
  items: Item[],
  read: Read
): Promise<{ currentVersion: string | undefined } | { refuse: string }> {
  const tooSlow = { refuse: "Reading the environment's tasks took too long. Try again." };

  // Primary reads: a promotion the replica has not applied must still make an approval stale.
  const current = await read(() => findCurrentWorkerVersion(environment, prisma));
  if (!current.ok) return tooSlow;
  const currentVersion = current.value?.version;
  const versions = [
    ...new Set(items.flatMap((item) => item.options?.lockToVersion ?? currentVersion ?? [])),
  ];
  const known = await read(() =>
    versions.length === 0
      ? Promise.resolve([])
      : prisma.backgroundWorkerTask.findMany({
          where: {
            runtimeEnvironmentId: environment.id,
            slug: { in: boundedIn([...new Set(items.map((item) => item.taskId))]) },
            worker: { version: { in: boundedIn(versions) } },
          },
          select: { slug: true, worker: { select: { version: true } } },
        })
  );
  if (!known.ok) return tooSlow;

  const found = new Set(known.value.map((task) => `${task.worker.version}\n${task.slug}`));
  for (const item of items) {
    const version = item.options?.lockToVersion ?? currentVersion;
    if (version === undefined) {
      return {
        refuse: `${environmentName} has no current version yet, so no task can be triggered. Deploy, or run the dev command for the dev environment. Nothing was triggered.`,
      };
    }
    if (!found.has(`${version}\n${item.taskId}`)) {
      return {
        refuse: `Task ${namedTask(item.taskId)} was not found in version ${version} of ${environmentName}, see list_tasks; nothing was triggered.`,
      };
    }
  }
  return { currentVersion };
}
