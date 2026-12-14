import type {
  EnvironmentType,
  MachinePreset,
  PlacementTag,
  RunAnnotations,
} from "@trigger.dev/core/v3";

export interface WorkloadManagerOptions {
  workloadApiProtocol: "http" | "https";
  workloadApiDomain?: string; // If unset, will use orchestrator-specific default
  workloadApiPort: number;
  warmStartUrl?: string;
  metadataUrl?: string;
  imagePullSecrets?: string[];
  heartbeatIntervalSeconds?: number;
  snapshotPollIntervalSeconds?: number;
  additionalEnvVars?: Record<string, string>;
  dockerAutoremove?: boolean;
  // Whether CRIU checkpoint/restore is enabled for this deployment
  checkpointsEnabled?: boolean;
  /** Report a create that left nothing running as WorkloadNotCreatedError, so its run is released. */
  releaseUnstartedRuns?: boolean;
}

export interface WorkloadManager {
  create: (opts: WorkloadManagerCreateOptions) => Promise<unknown>;
}

export interface WorkloadManagerCreateOptions {
  image: string;
  // A prebuilt template of the image, as the deployment recorded it; unvalidated.
  templateKey?: string;
  machine: MachinePreset;
  version: string;
  nextAttemptNumber?: number;
  dequeuedAt: Date;
  placementTags?: PlacementTag[];
  // The runner that executed the run's previous attempt.
  previousRunnerId?: string;
  // Timing context (populated by supervisor handler, included in wide event)
  dequeueResponseMs?: number;
  pollingIntervalMs?: number;
  warmStartCheckMs?: number;
  // identifiers
  envId: string;
  envType: EnvironmentType;
  orgId: string;
  projectId: string;
  deploymentFriendlyId: string;
  deploymentVersion: string;
  // Canonical runtime identifier (e.g. "node", "node-22", "node-24")
  runtime?: string;
  // When set, overrides the TRIGGER_DEPLOYMENT_ID value the runner forwards as its identity header.
  deploymentToken?: string;
  workloadNetwork?: "proxy";
  runId: string;
  runFriendlyId: string;
  snapshotId: string;
  snapshotFriendlyId: string;
  // Trace context for OTel span emission (W3C format: { traceparent: "00-...", tracestate?: "..." })
  traceContext?: Record<string, unknown>;
  annotations?: RunAnnotations;
  // private networking
  hasPrivateLink?: boolean;
  // Network caps for a microVM guest's pod, as Kubernetes quantities such as "100M".
  bandwidth?: { egress?: string; ingress?: string };
}
