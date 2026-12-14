export type OneAtATime<Label> = {
  /** Runs the task unless a call is in flight. Resolves to false for a call that ran nothing. */
  (label: Label): Promise<boolean>;
  /**
   * The call in flight, if there is one: the label it was made with, and a promise that resolves
   * once it has finished, whether or not it threw.
   */
  inFlight(): { label: Label; finished: Promise<void> } | undefined;
};

/**
 * Wraps `task` so that a call made while an earlier one is still running does nothing. The
 * returned function resolves to false for such a call, and to true once a call it ran has
 * finished. A call that throws releases it for the next one.
 *
 * The managed controller sends its run heartbeats through this. Heartbeat messages from the task
 * process can arrive faster than the platform answers (a process that was frozen and continues,
 * a task process asking for a replacement token), and each one sent would cost the platform a
 * heartbeat and could be answered with a newly minted token.
 *
 * A call is made with a label, which says what the call in flight is to whoever has to decide
 * whether to wait for it.
 */
export function oneAtATime<Label = void>(task: (label: Label) => Promise<void>): OneAtATime<Label> {
  let current: { label: Label; finished: Promise<void> } | undefined;

  const run = async (label: Label) => {
    if (current) return false;

    const running = task(label);
    const call = { label, finished: running.then(noop, noop) };
    current = call;
    try {
      await running;
      return true;
    } finally {
      if (current === call) current = undefined;
    }
  };

  return Object.assign(run, { inFlight: () => current });
}

function noop() {}
