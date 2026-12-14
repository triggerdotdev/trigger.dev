import {
  RUN_TOKEN_EXPIRY_BUFFER_SECONDS,
  RUN_TOKEN_REFRESH_BEFORE_EXPIRY_SECONDS,
  type RunTokenHeartbeatReport,
  type RunTokenInstallResult,
  type RunTokenRefreshTrigger,
} from "@trigger.dev/core/v3/workers";

export type RunTokenUpdate = { runId: string; attemptNumber: number; token: string };
export type RunTokenInstaller = (update: RunTokenUpdate) => Promise<RunTokenInstallResult>;

type InstallReport = NonNullable<RunTokenHeartbeatReport["installation"]>;

/**
 * Tracks a token installed in one attempt's task process: the run token, and with a second
 * instance the token the process sends with its telemetry. It reports the installed expiry on
 * heartbeats so the server can decide when a replacement is due, and installs replacements with an
 * acknowledgement from the task process. Failed installs keep the old expiry, so the next
 * heartbeat asks again.
 *
 * The run token and a telemetry token carry the run and attempt they were minted for, and only a
 * replacement for the same attempt is installed. The token sent with telemetry can also be the
 * environment's long-lived token, which names no run: that one is replaced by a newer
 * environment token or by a telemetry token for this attempt.
 */
export class RunTokenRefresher {
  private expiresAt?: number;
  private keyId?: string;
  private namesRun = true;
  private installing = false;
  private installed = 0;
  private pendingReport?: InstallReport;

  constructor(
    private readonly opts: {
      runId: string;
      attemptNumber: number;
      /** TRIGGER_RUN_TOKEN from the attempt's start response, if one was issued. */
      initialToken: string | undefined;
      install: RunTokenInstaller;
      now?: () => number;
    }
  ) {
    const claims = opts.initialToken ? claimsOf(opts.initialToken) : undefined;
    this.expiresAt = claims?.exp;
    if (claims && opts.initialToken) this.track(opts.initialToken, claims);
  }

  private track(token: string, claims: TokenClaims) {
    this.namesRun = namesRun(claims);
    // The key id says when a telemetry token's key stopped signing. An environment token is
    // signed by another key, which that comparison must not see.
    this.keyId = this.namesRun ? keyIdOf(token) : undefined;
  }

  /** Undefined when this attempt has no run token, or while a replacement is being installed. */
  report(trigger: RunTokenRefreshTrigger): RunTokenHeartbeatReport | undefined {
    if (this.expiresAt === undefined || this.installing) return undefined;
    return {
      expiresAt: this.expiresAt,
      trigger,
      installation: this.pendingReport,
      keyId: this.keyId,
    };
  }

  /** True when the installed token is an environment's long-lived token, which names no run. */
  get holdsEnvironmentToken(): boolean {
    return this.expiresAt !== undefined && !this.namesRun;
  }

  /** How many replacements have been installed in place of the attempt's first token. */
  get replacements(): number {
    return this.installed;
  }

  /** True when this attempt has a token to keep fresh. */
  get hasToken(): boolean {
    return this.expiresAt !== undefined;
  }

  /** True once the installed token has expired, e.g. after the machine was asleep. */
  get isExpired(): boolean {
    return this.expiresAt !== undefined && this.expiresAt <= this.nowSeconds();
  }

  get hasUsableToken(): boolean {
    return (
      this.expiresAt !== undefined &&
      this.expiresAt > this.nowSeconds() + RUN_TOKEN_EXPIRY_BUFFER_SECONDS
    );
  }

  get isDue(): boolean {
    return (
      this.expiresAt !== undefined &&
      this.expiresAt - this.nowSeconds() <= RUN_TOKEN_REFRESH_BEFORE_EXPIRY_SECONDS
    );
  }

  /** Call after the heartbeat that carried `sent` succeeded, with any replacement it returned. */
  async handleHeartbeatResponse(
    sent: RunTokenHeartbeatReport | undefined,
    replacement: string | undefined
  ): Promise<RunTokenInstallResult | undefined> {
    if (!sent || this.installing) return undefined;
    if (sent.installation === this.pendingReport) this.pendingReport = undefined;
    if (!replacement) return undefined;

    const claims = claimsOf(replacement);
    let outcome: RunTokenInstallResult;

    // A token that names a run must name this attempt. One that names none is an environment
    // token, installed only in place of another: it never replaces a token of this attempt.
    const acceptable =
      claims?.exp !== undefined &&
      claims.exp > this.nowSeconds() &&
      (namesRun(claims)
        ? claims.run_id === this.opts.runId && claims.attempt === this.opts.attemptNumber
        : !this.namesRun);

    if (!claims || !acceptable) {
      outcome = { result: "failure", reason: "invalid_token" };
    } else {
      this.installing = true;
      try {
        outcome = await this.opts.install({
          runId: this.opts.runId,
          attemptNumber: this.opts.attemptNumber,
          token: replacement,
        });
      } finally {
        this.installing = false;
      }

      if (outcome.result === "success") {
        this.installed++;
        this.expiresAt = claims.exp;
        this.track(replacement, claims);
      }
    }

    this.pendingReport = { ...outcome, trigger: sent.trigger };
    return outcome;
  }

  private nowSeconds() {
    return (this.opts.now?.() ?? Date.now()) / 1_000;
  }
}

/**
 * The heartbeat fields for the token an attempt sends with its telemetry: the report goes in the
 * field that names the kind of token the runner holds.
 */
export function telemetryTokenReportFields(
  refresher: RunTokenRefresher | undefined,
  trigger: RunTokenRefreshTrigger
): { telemetryToken?: RunTokenHeartbeatReport; environmentToken?: RunTokenHeartbeatReport } {
  const report = refresher?.report(trigger);
  if (!refresher || !report) return {};

  return refresher.holdsEnvironmentToken
    ? { environmentToken: report }
    : { telemetryToken: report };
}

type TokenClaims = { exp?: number; run_id?: unknown; attempt?: unknown };

function namesRun(claims: TokenClaims): boolean {
  return claims.run_id !== undefined || claims.attempt !== undefined;
}

export function hasUsableRunToken(token: string | undefined, runId: string, attempt: number) {
  const claims = token && claimsOf(token);
  return (
    !!claims &&
    claims.run_id === runId &&
    claims.attempt === attempt &&
    claims.exp !== undefined &&
    claims.exp > Date.now() / 1000 + RUN_TOKEN_EXPIRY_BUFFER_SECONDS
  );
}

// Not verification: the token came from the control plane, this only reads timing and identity.
function claimsOf(token: string): TokenClaims | undefined {
  const payload = token.split(".")[1];
  if (!payload) return undefined;

  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!claims || typeof claims !== "object") return undefined;
    return {
      exp: typeof claims.exp === "number" ? claims.exp : undefined,
      run_id: claims.run_id,
      attempt: claims.attempt,
    };
  } catch {
    return undefined;
  }
}

/** The id of the key that signed the token, from its header. */
function keyIdOf(token: string): string | undefined {
  try {
    const header = JSON.parse(Buffer.from(token.split(".")[0] ?? "", "base64url").toString("utf8"));
    return typeof header?.kid === "string" ? header.kid : undefined;
  } catch {
    return undefined;
  }
}
