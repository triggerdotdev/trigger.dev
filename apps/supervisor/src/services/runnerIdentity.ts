import { readFile } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import { SimpleStructuredLogger } from "@trigger.dev/core/v3/utils/structuredLogger";
import { Counter } from "prom-client";
import { register } from "../metrics.js";
import { isIP } from "node:net";

const REQUEST_TIMEOUT_MS = 3_000;
const ERROR_BACKOFF_MS = 1_000;
// How long an answer may serve lookups that grant nothing (logs, the snapshot poll).
const CACHE_TTL_MS = 5_000;
// The kubelet refreshes a projected token well before it expires.
const TOKEN_TTL_MS = 60_000;

const lookupsTotal = new Counter({
  name: "supervisor_runner_identity_lookups_total",
  help: "Runner lookups asked of the run operator, by outcome",
  labelNames: ["outcome"] as const,
  registers: [register],
});

export function sourceAddress(ip: string | undefined): string | undefined {
  if (!ip) return undefined;
  const normalized = ip.startsWith("::ffff:") ? ip.slice(7) : ip;
  return isIP(normalized) ? normalized : undefined;
}

export type RunnerIdentityOptions = {
  /** The run operator's runner identity endpoint, e.g. http://run-operator.compute-system:8082 */
  url: string;
  /** A projected ServiceAccount token minted for the operator's runner identity audience. */
  tokenPath: string;
};

/**
 * Names the runner behind a workload request by asking the run operator which runner owns the
 * caller's address. The operator only answers for pods on this supervisor's own node, which it
 * learns from the token, so this supervisor needs no pod read at all. Fails closed: when the
 * operator cannot be reached, nobody is named.
 */
export class RunnerIdentity {
  private readonly logger = new SimpleStructuredLogger("runner-identity");
  /** Lookups in flight, so one address has at most one at a time. */
  private readonly lookups = new Map<string, Promise<string | undefined>>();
  private readonly answers = new Map<string, { runnerId: string; until: number }>();
  private token?: { value: string; until: number };

  constructor(private readonly opts: RunnerIdentityOptions) {}

  async start() {}

  async stop() {}

  /**
   * With `confirm`, for anything that grants access, the operator is always asked. Otherwise a
   * recent answer will do.
   */
  async runnerIdFor(
    remoteAddress: string | undefined,
    opts: { confirm?: boolean } = {}
  ): Promise<string | undefined> {
    const ip = sourceAddress(remoteAddress);
    if (!ip) return undefined;
    if (!opts.confirm) {
      const recent = this.answers.get(ip);
      if (recent && recent.until > Date.now()) return recent.runnerId;
    }
    const pending = this.lookups.get(ip);
    if (pending) return pending;
    const result = this.ask(ip).finally(() => this.lookups.delete(ip));
    this.lookups.set(ip, result);
    return result;
  }

  private async ask(ip: string): Promise<string | undefined> {
    try {
      const base = this.opts.url.replace(/\/+$/, "");
      const res = await fetch(`${base}/runners/by-ip/${encodeURIComponent(ip)}`, {
        headers: { authorization: `Bearer ${await this.readToken()}` },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (res.status === 404) {
        lookupsTotal.inc({ outcome: "unknown" });
        this.answers.delete(ip);
        return undefined;
      }
      if (!res.ok) {
        throw new Error(`run operator answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
      }
      const { name } = (await res.json()) as { name?: unknown };
      if (typeof name !== "string" || !name) {
        throw new Error("run operator answered without a runner name");
      }
      lookupsTotal.inc({ outcome: "found" });
      this.answers.set(ip, { runnerId: name, until: Date.now() + CACHE_TTL_MS });
      if (this.answers.size > 10_000) this.answers.clear();
      return name;
    } catch (error) {
      lookupsTotal.inc({ outcome: "error" });
      this.logger.warn("Runner lookup at the run operator failed", { ip, error });
      // Held in flight a while, so callers from this address back off while the operator recovers.
      await setTimeout(ERROR_BACKOFF_MS);
      return undefined;
    }
  }

  private async readToken(): Promise<string> {
    if (this.token && this.token.until > Date.now()) return this.token.value;
    const value = (await readFile(this.opts.tokenPath, "utf8")).trim();
    this.token = { value, until: Date.now() + TOKEN_TTL_MS };
    return value;
  }
}
