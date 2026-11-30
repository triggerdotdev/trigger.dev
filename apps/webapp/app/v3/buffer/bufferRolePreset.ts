/**
 * What a buffer-only process (`BUFFERED_TASKS_ROLE=ingest` or `consumer`) turns off. These processes only
 * store items or turn them into runs: they trigger through the run engine but never run its
 * workers, dequeue, replicate or send alerts. Each key is an existing flag, and the role wins over
 * the shared environment: deployments usually give every service the same env (with replication
 * or workers on), and a consumer doing that work is never wanted.
 */
const BUFFER_ONLY_PRESET: Record<string, string> = {
  WORKER_ENABLED: "false",
  COMMON_WORKER_ENABLED: "false",
  BATCH_TRIGGER_WORKER_ENABLED: "false",
  ADMIN_WORKER_ENABLED: "false",
  ALERTS_WORKER_ENABLED: "false",
  ALERT_ENGINE_WORKER_ENABLED: "false",
  DEPLOYMENT_CHECKS_WORKER_ENABLED: "false",
  BILLING_LIMIT_WORKER_ENABLED: "false",
  // Compared with "0", unlike the workers above.
  SCHEDULE_WORKER_ENABLED: "0",
  WEBHOOK_WORKER_ENABLED: "false",
  // RunEngine worker, RunQueue master queue consumers and batch queue consumers.
  RUN_ENGINE_WORKER_ENABLED: "0",
  RUN_ENGINE_TTL_CONSUMERS_DISABLED: "true",
  RUN_ENGINE_SNAPSHOT_RECOVERY_SWEEP_ENABLED: "0",
  RUN_ENGINE_WORKER_QUEUE_OBSERVER_ENABLED: "0",
  BATCH_QUEUE_WORKER_ENABLED: "false",
  QUEUE_METRICS_CONSUMER_ENABLED: "0",
  TRIGGER_MOLLIFIER_DRAINER_ENABLED: "0",
  TRIGGER_MOLLIFIER_STALE_SWEEP_ENABLED: "0",
  // Logical replication to ClickHouse, each with its own leader election.
  RUN_REPLICATION_ENABLED: "0",
  SESSION_REPLICATION_ENABLED: "0",
  WEBHOOK_DELIVERIES_REPLICATION_ENABLED: "0",
};

/** Must run before the env schema is built: several defaults read `WORKER_ENABLED` there. */
export function applyBufferRolePreset(processEnv: NodeJS.ProcessEnv) {
  const role = processEnv.BUFFERED_TASKS_ROLE;
  if (role !== "ingest" && role !== "consumer") return;
  for (const [key, value] of Object.entries(BUFFER_ONLY_PRESET)) {
    processEnv[key] = value;
  }
}
