/**
 * How long a restore waits for a heartbeat that is already in flight. A heartbeat is answered or
 * fails within 10 seconds (the request's own timeout), and a replacement token it brings is
 * installed, or the install given up on, within 5 more.
 *
 * Kept a few seconds longer than the platform's floor for a report of an expired token (12
 * seconds): when the heartbeat in flight was issued the replacement and its answer is lost, the
 * restore's own report, sent when this runs out, is issued another.
 */
export const RESTORE_HEARTBEAT_WAIT_MS = 15_000;

export type RestoreHeartbeatOutcome = {
  /** What became of the heartbeat that was in flight when the restore began. */
  waited: "nothing_in_flight" | "answered" | "timed_out";
  /**
   * Whether the restore sent a report of its own: as the only heartbeat in flight, or beside
   * one that was still unanswered.
   */
  sent: "no" | "alone" | "alongside";
};

/**
 * Gets a restored run's tokens reported, and any replacement installed, before the run continues
 * and its task is released to export again.
 *
 * The platform issues a run one replacement telemetry token in a while, to whichever heartbeat
 * asks first. A heartbeat the task process asked for can be in flight when the restore begins,
 * and then that one is answered with the replacement and a report sent beside it is answered
 * with nothing. So the restore first waits for that heartbeat to be answered and its token
 * installed, and sends a report of its own only when the tokens still need one. Its own report
 * is sent as the one heartbeat in flight, so no other can be issued the replacement meanwhile.
 *
 * The wait is bounded. When it runs out, or another heartbeat is in flight that is not worth
 * waiting for, the restore reports beside it, as it did before, and the run continues with
 * whatever token it holds: later heartbeats report it again.
 */
export async function heartbeatBeforeContinue(options: {
  /**
   * The heartbeat in flight that can be answered with this run's replacement: one sent for the
   * restored snapshot. Resolves once its answer has been handled. Leave out a heartbeat sent
   * before the run was suspended, which is answered with nothing.
   */
  inFlight: Promise<void> | undefined;
  /** False once the tokens no longer need the restore's own report. */
  stillNeeded: () => boolean;
  /** Sends the report as the one heartbeat in flight. False when another is in flight. */
  send: () => Promise<boolean>;
  /** Sends the report beside whatever is in flight. */
  sendAlongside: () => Promise<void>;
  waitMs?: number;
}): Promise<RestoreHeartbeatOutcome> {
  let waited: RestoreHeartbeatOutcome["waited"] = "nothing_in_flight";

  if (options.inFlight) {
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<"timed_out">((resolve) => {
      timer = setTimeout(() => resolve("timed_out"), options.waitMs ?? RESTORE_HEARTBEAT_WAIT_MS);
    });
    waited = await Promise.race([options.inFlight.then(() => "answered" as const), timedOut]);
    clearTimeout(timer);
  }

  if (!options.stillNeeded()) return { waited, sent: "no" };

  if (await options.send()) return { waited, sent: "alone" };

  await options.sendAlongside();
  return { waited, sent: "alongside" };
}
