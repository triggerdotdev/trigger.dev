import { z } from "zod";
import { type PrismaClientOrTransaction } from "~/db.server";
import { effectiveEnvironmentVariables } from "~/services/secretProxy/variables.server";

const BuildArgs = z.record(z.string(), z.string());

/** The source's build args minus those named like a variable builds can no longer read. */
export async function withoutBuildArgsUnavailableInBuilds(
  db: PrismaClientOrTransaction,
  environment: { id: string; projectId: string },
  plaintext: string
): Promise<{ plaintext: string; dropped: string[] }> {
  const buildArgs = BuildArgs.parse(JSON.parse(plaintext));
  const unavailable = new Set(
    (await effectiveEnvironmentVariables(db, environment.projectId, environment.id))
      .filter((variable) => !variable.availability.builds)
      .map((variable) => variable.key)
  );
  const dropped = Object.keys(buildArgs).filter((name) => unavailable.has(name));
  if (dropped.length === 0) return { plaintext, dropped };
  const kept = Object.entries(buildArgs).filter(([name]) => !unavailable.has(name));
  return { plaintext: JSON.stringify(Object.fromEntries(kept)), dropped };
}
