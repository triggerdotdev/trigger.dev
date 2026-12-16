import {
  AbortTaskRunError,
  apiClientManager,
  logger,
  RunRecordTooLargeError,
  RunRecordWriter,
  runtime,
  SDK_CREDENTIAL_OPERATION_HEADER,
  SDK_CREDENTIAL_REASON_HEADER,
  SSEStreamSubscription,
  STREAM_START_HEADER,
  taskContext,
  type AnyTask,
  type Context,
  type TaskIdentifier,
  type TaskOptions,
  type TaskOutput,
  type TaskPayload,
  type TriggerOptions,
} from "@trigger.dev/core/v3";
import { runs } from "./runs.js";
import { createTask, trigger, type Task } from "./shared.js";

/** The run streams that carry a sandbox's calls in and its replies out. */
const STREAM = "$sandbox";
const PROTOCOL_VERSION = 1;

const DEFAULT_IDLE_TIMEOUT_SECONDS = 30;
const DEFAULT_SUSPEND_TIMEOUT = "1h";
const INPUT_WINDOW_SECONDS = 600;
/** After this long with no output while calls are pending, the caller checks on the sandbox. */
const OUTPUT_WINDOW_SECONDS = 30;
const MAX_OUTPUT_WINDOW_SECONDS = 120;
const STALL_MARGIN_SECONDS = 15;
const DRAIN_WINDOW_SECONDS = 1;
const DRAIN_DEADLINE_MS = 10_000;
const READER_MAX_RETRIES = 5;
const READER_MAX_FAILED_WINDOWS = 3;
const READER_LINGER_MS = 5_000;
const STOP_GRACE_MS = 10_000;
const KILL_GRACE_MS = 5_000;
const MAX_CHUNK_CHARS = 64 * 1024;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_FILE_BASE64_CHARS = Math.ceil(MAX_FILE_BYTES / 3) * 4;
/** `box.exec` and `box.files` send these names, so a custom command cannot use them. */
const BUILTIN_COMMAND_NAMES = ["exec", "files.read", "files.write"];
const MAX_CAPTURED_CHARS = 1_000_000;
const MAX_ERROR_MESSAGE_CHARS = 10_000;
/** How long a call id is remembered after it finishes. Longer than a send can be retried for. */
const DUPLICATE_WINDOW_MS = 15 * 60_000;
/** The reader repeats a failed status check itself, so the request is not retried as well. */
const STATUS_CHECK = { retry: { maxAttempts: 1 } };
/** The `code` the API answers with when a sandbox command is sent to an ordinary run. */
const NOT_A_SANDBOX = "not_a_sandbox";

// ─── wire protocol ──────────────────────────────────────────────────

type InRecord =
  /** `v` is the protocol version the caller speaks. A sandbox refuses a newer one than its own. */
  | { t: "call"; v?: number; id: string; name: string; input: unknown }
  | { t: "cancel"; id: string }
  | { t: "stop" }
  /** Carries nothing. Sending it re-runs the server's wake of a suspended sandbox. */
  | { t: "wake" };

type Reply =
  /** `n` counts a call's events from 0, so a caller can drop one that is delivered twice. */
  | { t: "event"; id: string; n: number; data: unknown }
  | { t: "result"; id: string; output: unknown }
  | { t: "error"; id: string; error: { code: string; message: string } };

type OutRecord = Reply | { t: "closed"; reason: string; message?: string };

// ─── public types ───────────────────────────────────────────────────

export type SandboxErrorCode =
  /** The sandbox run has ended. A call that was in flight may or may not have run. */
  | "sandbox_closed"
  /** The command threw. */
  | "failed"
  | "unknown_command"
  /** The command was cancelled in the sandbox. */
  | "canceled"
  /** The caller's `signal` aborted. The sandbox was asked to cancel the command. */
  | "aborted"
  /** A result, an event or a file was larger than the limit. */
  | "too_large"
  /** The sandbox was deployed with an older SDK version than the caller needs. */
  | "unsupported"
  /** `onBoot` threw, so the sandbox never served a call. The message is the error it threw. */
  | "boot_failed"
  /** The run is not a sandbox, so nothing in it answers commands. */
  | "not_a_sandbox"
  /** The credential may not send commands to this sandbox, or may not read its replies. */
  | "forbidden";

export class SandboxError extends Error {
  constructor(
    readonly code: SandboxErrorCode | (string & {}),
    message: string,
    readonly callId?: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = "SandboxError";
  }
}

export type CommandContext<TEvent = unknown> = {
  callId: string;
  /** Aborted when the caller cancels this call or the sandbox stops. */
  signal: AbortSignal;
  /** Send an event to the caller. Await it, so a command that emits a lot is slowed down. */
  emit: (event: TEvent) => Promise<void>;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyCommand = (input: any, ctx: CommandContext<any>) => unknown;
export type Commands = Record<string, AnyCommand>;

type InputOf<F> = F extends (input: infer I, ...rest: never[]) => unknown ? I : never;
type EventOf<F> = F extends (input: never, ctx: CommandContext<infer E>) => unknown
  ? 0 extends 1 & E
    ? unknown
    : E
  : never;
type OutputOf<F> = F extends (...args: never[]) => infer R ? Awaited<R> : never;

/** A command that takes no input can be called without one. */
type CallArgs<F> =
  undefined extends InputOf<F>
    ? [input?: InputOf<F>, options?: CallOptions<EventOf<F>>]
    : [input: InputOf<F>, options?: CallOptions<EventOf<F>>];

declare const commandsBrand: unique symbol;
/** The output of a sandbox run. Carries the command types so `connect<typeof sandbox>()` infers them. */
export type SandboxExit<C extends Commands = Commands> = {
  reason: "stopped" | "timeout";
  [commandsBrand]?: C;
};

/** A task made by `sandboxes.define()`. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnySandboxTask = Task<string, any, SandboxExit<any>>;

type CommandsOf<T> = T extends AnySandboxTask
  ? TaskOutput<T> extends SandboxExit<infer C>
    ? C
    : Commands
  : T extends Commands
    ? T
    : Commands;

export type ExecOptions = {
  cwd?: string;
  env?: Record<string, string>;
  /** Written to the process's stdin, which is then closed. */
  stdin?: string;
  /** The process group is killed after this long. */
  timeoutMs?: number;
};
export type ExecCallOptions = ExecOptions & {
  /** Called with output as it arrives. A chunk can end in the middle of a line. */
  onStdout?: (data: string) => void;
  onStderr?: (data: string) => void;
  /** Called once per complete line, without its line ending. Use it for JSON-lines output. */
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
  /** Stops waiting and kills the process. */
  signal?: AbortSignal;
};
type ExecInput = ExecOptions & { cmd: string | string[] };
type ExecEvent = { stream: "stdout" | "stderr"; data: string };
type ExecExit = { exitCode: number | null; signal: string | null; timedOut: boolean };
export type ExecResult = ExecExit & {
  stdout: string;
  stderr: string;
  /** `stdout` or `stderr` hold only the end of the output. The callbacks received all of it. */
  truncated: boolean;
};

type ServeOptions<C extends Commands> = {
  /** Your own commands, called with `box.call(name, input)`. */
  commands?: C;
  /** Working directory for `exec` and for relative file paths. */
  cwd?: string;
  /** Seconds with no call running before the run suspends. Default 30. */
  idleTimeoutInSeconds?: number;
  /** How long the sandbox stays suspended with no call before its run completes. Default "1h". */
  suspendTimeout?: string;
};

export type CallOptions<TEvent = unknown> = {
  onEvent?: (event: TEvent) => void;
  /** Stops waiting and asks the sandbox to cancel the command. */
  signal?: AbortSignal;
};

// ─── inside the sandbox ─────────────────────────────────────────────

/**
 * Serves calls sent to this run until it is stopped, or until it has been suspended for `suspendTimeout`
 * with no call.
 */
async function serve<C extends Commands>(options: ServeOptions<C>): Promise<SandboxExit<C>> {
  const ctx = taskContext.ctx;
  if (!ctx) throw new Error("A sandbox can only be served inside a task run");

  const runId = ctx.run.id;
  const apiClient = apiClientManager.clientOrThrow();
  const idleMs = (options.idleTimeoutInSeconds ?? DEFAULT_IDLE_TIMEOUT_SECONDS) * 1000;
  const handlers: Commands = { ...builtinCommands(options.cwd), ...options.commands };

  const running = new Map<string, AbortController>();
  // Finished calls, and cancels that arrived before their call, with the time each was added.
  const finished = new Map<string, number>();
  const earlyCancels = new Map<string, number>();
  let admitted = 0;
  let stopped = false;
  let outputFailed = false;
  /** Set once the sandbox has said it is closed. Nothing is written after that. */
  let sealed = false;

  let wake = () => {};
  /** Resolves on the next change of state, or with "idle" after `idleForMs` without one. */
  const nextChange = (idleForMs?: number) =>
    new Promise<"changed" | "idle">((resolve) => {
      const timer =
        idleForMs === undefined ? undefined : setTimeout(() => resolve("idle"), idleForMs);
      wake = () => {
        clearTimeout(timer);
        resolve("changed");
      };
    });

  const out = new RunRecordWriter({
    createStream: () => apiClient.createStream(runId, "self", STREAM),
    onFailure: () => {
      outputFailed = true;
      wake();
    },
  });
  /** A failed append is reported by `out.close()`, which fails the run. */
  const write = (record: OutRecord): Promise<void> => {
    if (sealed) return Promise.resolve();
    const written = out.write(record);
    written.catch(() => {});
    return written;
  };
  const replyError = (id: string, code: string, message: string) =>
    void write({
      t: "error",
      id,
      error: { code, message: message.slice(0, MAX_ERROR_MESSAGE_CHARS) },
    });
  const reply = (id: string, output: unknown) => {
    try {
      void write({ t: "result", id, output });
    } catch (error) {
      if (error instanceof RunRecordTooLargeError) {
        replyError(id, "too_large", "The result is larger than one record can hold");
      } else replyError(id, "failed", `The result could not be serialized: ${error}`);
    }
  };

  const finish = (id: string) => {
    running.delete(id);
    remember(finished, id);
    wake();
  };

  const start = (record: Extract<InRecord, { t: "call" }>) => {
    // A send can be delivered twice. The id is reserved before the command runs.
    if (running.has(record.id) || finished.has(record.id)) return;
    admitted++;
    const abort = new AbortController();
    running.set(record.id, abort);

    const handler = Object.hasOwn(handlers, record.name) ? handlers[record.name] : undefined;
    const cancelled = earlyCancels.delete(record.id);
    const unsupported = typeof record.v === "number" && record.v > PROTOCOL_VERSION;
    if (stopped || cancelled || unsupported || !handler) {
      if (stopped) replyError(record.id, "sandbox_closed", "The sandbox is stopping");
      else if (unsupported) {
        replyError(
          record.id,
          "unsupported",
          "The sandbox runs an older SDK version than this call needs. Start a new sandbox."
        );
      } else if (cancelled) replyError(record.id, "canceled", "The call was cancelled");
      else replyError(record.id, "unknown_command", `Unknown command "${record.name}"`);
      finish(record.id);
      return;
    }

    let events = 0;
    logger
      .trace(`sandbox ${record.name}`, async () =>
        handler(record.input, {
          callId: record.id,
          signal: abort.signal,
          emit: (data: unknown) => {
            try {
              return write({ t: "event", id: record.id, n: events++, data });
            } catch (error) {
              if (!(error instanceof RunRecordTooLargeError)) throw error;
              throw new SandboxError("too_large", "The event is larger than one record can hold");
            }
          },
        })
      )
      .then(
        (output) => {
          if (abort.signal.aborted) replyError(record.id, "canceled", "The call was cancelled");
          else reply(record.id, output ?? null);
        },
        (error) =>
          replyError(
            record.id,
            abort.signal.aborted
              ? "canceled"
              : error instanceof SandboxError
                ? error.code
                : "failed",
            error instanceof Error ? error.message : String(error)
          )
      )
      .finally(() => finish(record.id));
  };

  const handle = (record: InRecord) => {
    if (record?.t === "call" && typeof record.id === "string") start(record);
    else if (record?.t === "cancel") {
      const call = running.get(record.id);
      if (call) call.abort();
      else if (!finished.has(record.id)) remember(earlyCancels, record.id);
    } else if (record?.t === "stop") stopped = true;
    wake();
  };

  // The input stream is the source of truth, and this is its only reader. `cursor` is the last
  // record handled: it moves in the same step that hands the record to `handle`.
  let cursor: string | undefined;
  const readInput = async (windowSeconds: number, signal?: AbortSignal) => {
    const stream = await apiClient.fetchStream<unknown>(runId, `input/${STREAM}`, {
      signal,
      timeoutInSeconds: windowSeconds,
      lastEventId: cursor,
      onPart: (part) => {
        cursor = part.id;
        handle(parseRecord(part.chunk) as InRecord);
      },
    });
    for await (const _ of stream) {
      // Records are handled in `onPart`, in order.
    }
  };
  const startTail = () => {
    const abort = new AbortController();
    const done = (async () => {
      while (!abort.signal.aborted) {
        await readInput(INPUT_WINDOW_SECONDS, abort.signal).catch(() => sleep(500));
      }
    })();
    return async () => {
      abort.abort();
      await done;
    };
  };

  let parks = 0;
  /** Suspends the run until a record arrives after `cursor`. False when `suspendTimeout` passed first. */
  const park = async (): Promise<boolean> => {
    const waitpoint = await apiClient.createInputStreamWaitpoint(runId, {
      streamId: STREAM,
      timeout: options.suspendTimeout ?? DEFAULT_SUSPEND_TIMEOUT,
      lastSeqNum: cursor === undefined ? undefined : Number(cursor),
      // A retried request must not leave the run blocked on two waitpoints.
      idempotencyKey: `sandbox-park:${runId}:${parks++}`,
    });
    if (!waitpoint.isBlocked) {
      await apiClient.waitForWaitpointToken({
        runFriendlyId: runId,
        waitpointFriendlyId: waitpoint.waitpointId,
      });
    }
    // The waitpoint is only a wake signal. Its payload is ignored: the tail reads from `cursor`.
    return (await runtime.waitUntil(waitpoint.waitpointId)).ok;
  };

  let exit: SandboxExit<C> | undefined;
  while (!exit) {
    const stopTail = startTail();
    // Awake: stay up while calls run, then for the idle window after the last one.
    while (!stopped && !outputFailed) {
      const next = await nextChange(running.size === 0 ? idleMs : undefined);
      if (next === "idle" && running.size === 0) break;
    }
    await stopTail();

    if (stopped || outputFailed) {
      for (const call of running.values()) call.abort();
      const graceEnds = Date.now() + STOP_GRACE_MS;
      while (running.size > 0 && Date.now() < graceEnds) await nextChange(graceEnds - Date.now());
      exit = { reason: "stopped" };
      break;
    }
    if (running.size > 0) continue; // a call was admitted while the tail was closing

    await out.close();
    if (await park()) continue;

    // Timed out. Read once more, so a call whose wake was missed is served before the run ends.
    const before = admitted;
    await readInput(DRAIN_WINDOW_SECONDS, AbortSignal.timeout(DRAIN_DEADLINE_MS)).catch(() => {});
    if (admitted === before && !stopped) exit = { reason: "timeout" };
  }

  const closing = write({ t: "closed", reason: exit.reason });
  sealed = true;
  await closing.catch(() => {});
  await out.close(); // throws if a record was lost, which fails the run
  return exit;
}

function builtinCommands(defaultCwd?: string): Commands {
  return {
    exec: async (
      input: ExecInput,
      { signal, emit }: CommandContext<ExecEvent>
    ): Promise<ExecExit> => {
      const { spawn } = await import("node:child_process");
      const [file, ...args] = typeof input.cmd === "string" ? ["bash", "-c", input.cmd] : input.cmd;
      const cwd = await resolvePath(input.cwd ?? ".", defaultCwd);
      // Without this, a missing directory is reported as a missing program.
      if (!(await isDirectory(cwd))) throw new Error(`cwd is not a directory: ${cwd}`);
      signal.throwIfAborted();
      const child = spawn(file!, args, {
        cwd,
        env: { ...process.env, ...input.env },
        detached: true, // its own process group, so a kill reaches the whole tree
        stdio: [input.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      });
      child.stdin?.on("error", () => {});
      child.stdin?.end(input.stdin);

      const kill = (sig: NodeJS.Signals) => {
        try {
          process.kill(-child.pid!, sig);
        } catch {
          // already gone
        }
      };
      let timedOut = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => {
        kill("SIGTERM");
        killTimer = setTimeout(() => kill("SIGKILL"), KILL_GRACE_MS);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      const timeout = input.timeoutMs
        ? setTimeout(() => {
            timedOut = true;
            kill("SIGKILL");
          }, input.timeoutMs)
        : undefined;

      for (const stream of ["stdout", "stderr"] as const) {
        const pipe = child[stream]!;
        pipe.setEncoding("utf8");
        pipe.on("data", (data: string) => {
          // One chunk in flight per pipe: a process that writes faster than the stream is paused.
          pipe.pause();
          let sent = Promise.resolve();
          for (let i = 0; i < data.length; i += MAX_CHUNK_CHARS) {
            sent = emit({ stream, data: data.slice(i, i + MAX_CHUNK_CHARS) });
          }
          void sent.then(
            () => pipe.resume(),
            () => kill("SIGKILL") // the output stream failed, so the sandbox is failing
          );
        });
      }

      try {
        return await new Promise<ExecExit>((resolve, reject) => {
          child.on("error", reject);
          child.on("close", (exitCode, sig) => resolve({ exitCode, signal: sig, timedOut }));
        });
      } finally {
        clearTimeout(timeout);
        clearTimeout(killTimer);
        signal.removeEventListener("abort", onAbort);
        // The leader has exited. Members of its group that ignored SIGTERM have not.
        if (signal.aborted || timedOut) kill("SIGKILL");
      }
    },

    // File content travels as base64, so its size on the wire does not depend on what it holds.
    "files.read": async (input: { path: string }) => {
      const { open } = await import("node:fs/promises");
      const file = await open(await resolvePath(input.path, defaultCwd), "r");
      try {
        const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
        let length = 0;
        while (length < buffer.length) {
          const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
          if (bytesRead === 0) break;
          length += bytesRead;
        }
        if (length > MAX_FILE_BYTES) throw tooLargeFile();
        return buffer.subarray(0, length).toString("base64");
      } finally {
        await file.close();
      }
    },

    "files.write": async (input: { path: string; content: string }) => {
      const { mkdir, writeFile } = await import("node:fs/promises");
      const { dirname } = await import("node:path");
      const content = Buffer.from(input.content, "base64");
      if (content.byteLength > MAX_FILE_BYTES) throw tooLargeFile();
      const path = await resolvePath(input.path, defaultCwd);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, content);
      return null;
    },
  };
}

const tooLargeFile = () =>
  new SandboxError("too_large", `Files over ${MAX_FILE_BYTES} bytes cannot be read or written`);

async function isDirectory(path: string) {
  const { stat } = await import("node:fs/promises");
  return stat(path).then(
    (stats) => stats.isDirectory(),
    () => false
  );
}

async function resolvePath(path: string, cwd?: string) {
  const { resolve } = await import("node:path");
  return resolve(cwd ?? process.cwd(), path);
}

/** Adds an id, and drops the ids that are too old for a retried request to repeat. */
function remember(ids: Map<string, number>, id: string) {
  const now = Date.now();
  for (const [oldest, addedAt] of ids) {
    if (now - addedAt < DUPLICATE_WINDOW_MS) break;
    ids.delete(oldest);
  }
  ids.set(id, now);
}

// ─── outside the sandbox ────────────────────────────────────────────

type Pending = { onReply: (reply: Reply) => void; reject: (error: unknown) => void };
type Reader = {
  /** Resolves once the reader holds its place on the output stream. */
  ready: Promise<void>;
  stop: () => void;
  /** Ends the current read early, so the reader looks at the state of the run again. */
  interrupt: () => void;
};

/** A handle to a running sandbox. Create it with `sandboxes.connect(runId)`. */
export class Sandbox<C extends Commands = Commands> {
  readonly #pending = new Map<string, Pending>();
  /** Pending calls that have been sent, so may have reached the sandbox. */
  readonly #sent = new Set<string>();
  #reader?: Reader;
  #linger?: ReturnType<typeof setTimeout>;
  #closed?: SandboxError;
  /** The status the run ended with, once known. The reader then reads what is left and closes. */
  #endedWith?: string;

  /** The run id of the sandbox task. */
  constructor(readonly id: string) {}

  /**
   * Run a process and wait for it to exit. A string runs through `bash -c`. An array runs directly
   * with no shell, so its arguments need no quoting. A non-zero exit code is a result, not an error.
   */
  async exec(cmd: string | string[], options: ExecCallOptions = {}): Promise<ExecResult> {
    const { signal, onStdout, onStderr, onStdoutLine, onStderrLine, ...input } = options;
    const captured = { stdout: "", stderr: "" };
    let truncated = false;
    const lines = { stdout: lineSplitter(onStdoutLine), stderr: lineSplitter(onStderrLine) };
    const exit = await this.#request<ExecExit>(
      callRecord("exec", { cmd, ...input }),
      signal,
      (event) => {
        const { stream, data } = event as ExecEvent;
        captured[stream] += data;
        if (captured[stream].length > 2 * MAX_CAPTURED_CHARS) {
          captured[stream] = captured[stream].slice(-MAX_CAPTURED_CHARS);
          truncated = true;
        }
        // Returned so that a callback that rejects fails the call instead of going unhandled.
        return settled([
          observed((stream === "stdout" ? onStdout : onStderr)?.(data)),
          ...lines[stream].push(data),
        ]);
      },
      // The last line of output has no line ending. It is passed on once the process has exited.
      () => settled([...lines.stdout.end(), ...lines.stderr.end()])
    );
    for (const stream of ["stdout", "stderr"] as const) {
      if (captured[stream].length > MAX_CAPTURED_CHARS) {
        captured[stream] = captured[stream].slice(-MAX_CAPTURED_CHARS);
        truncated = true;
      }
    }
    return { ...exit, ...captured, truncated };
  }

  /** Run one of the commands passed to `sandboxes.define({ commands })`. */
  call<K extends keyof C & string>(name: K, ...args: CallArgs<C[K]>): Promise<OutputOf<C[K]>> {
    const [input, options] = args;
    return this.#request(
      callRecord(name, input),
      options?.signal,
      options?.onEvent as ((event: unknown) => void) | undefined
    );
  }

  readonly files = {
    /** Read a file of up to 512 KB. Relative paths resolve from the sandbox's `cwd`. */
    read: async (path: string, options?: { encoding?: "utf8" | "base64" }): Promise<string> => {
      const content = await this.#request<string>(callRecord("files.read", { path }));
      return options?.encoding === "base64" ? content : base64ToUtf8(content);
    },
    /** Write a file of up to 512 KB, creating its directories. */
    write: async (path: string, content: string, options?: { encoding?: "utf8" | "base64" }) => {
      // Base64 from a tool is often wrapped in lines. The line breaks are not part of the file.
      const encoded =
        options?.encoding === "base64" ? content.replace(/\s/g, "") : utf8ToBase64(content);
      if (encoded.length > MAX_FILE_BASE64_CHARS) throw tooLargeFile();
      await this.#request(callRecord("files.write", { path, content: encoded }));
    },
  };

  /** Stop the sandbox: running commands are cancelled and the run completes. */
  async stop(): Promise<void> {
    try {
      // Settles when the sandbox reports that it closed, or its run has ended.
      await this.#request({ t: "stop" });
    } catch (error) {
      if (!(error instanceof SandboxError && error.code === "sandbox_closed")) throw error;
    }
  }

  #request<T>(
    record: InRecord,
    signal?: AbortSignal,
    onEvent?: (event: unknown) => unknown,
    /** Runs after the result has arrived and every `onEvent` callback has settled. */
    onResult?: () => unknown
  ): Promise<T> {
    if (this.#closed) return Promise.reject(this.#closed);
    const id = "id" in record ? record.id : crypto.randomUUID();
    const aborted = () => new SandboxError("aborted", "The call was aborted", id);
    if (signal?.aborted) return Promise.reject(aborted());

    return new Promise<T>((resolve, reject) => {
      let handedOff = false;
      let nextEvent = 0;
      /** Settles once every async `onEvent` callback so far has. */
      let callbacks: Promise<unknown> = Promise.resolve();
      let done = false;
      /** The sandbox has nothing more to say about this call. */
      const release = () => {
        if (!this.#pending.delete(id)) return false;
        this.#sent.delete(id);
        this.#releaseReader();
        return true;
      };
      const settle = (complete: () => void) => {
        if (done) return;
        done = true;
        signal?.removeEventListener("abort", onAbort);
        complete();
      };
      /** Rejects the call. While the sandbox may still be running it, also asks the sandbox to stop. */
      const fail = (error: unknown, cancel = false) => {
        const running = release();
        settle(() => reject(error));
        // The sandbox remembers a cancel that arrives before its call.
        if (cancel && handedOff && running) void this.#post({ t: "cancel", id }).catch(() => {});
      };
      const onAbort = () => fail(aborted(), true);

      this.#pending.set(id, {
        onReply: (reply) => {
          if (reply.t === "result") {
            // The sandbox is done with the call. It resolves once its callbacks are done too, and
            // until then the caller's signal can still reject it.
            release();
            callbacks
              .then(() => onResult?.())
              .then(
                () => settle(() => resolve(reply.output as T)),
                (error) => settle(() => reject(error))
              );
            return;
          }
          if (reply.t === "error") {
            return fail(new SandboxError(reply.error.code, reply.error.message, id));
          }
          if (reply.n < nextEvent) return; // an event that was appended twice
          nextEvent = reply.n + 1;
          try {
            const returned = onEvent?.(reply.data);
            if (returned instanceof Promise) {
              returned.catch((error) => fail(error, true));
              callbacks = Promise.all([callbacks, returned]);
              callbacks.catch(() => {});
            }
          } catch (error) {
            fail(error, true);
          }
        },
        reject: fail,
      });
      signal?.addEventListener("abort", onAbort, { once: true });

      // The reader holds its place on the output stream before the call is sent, so a reply
      // written straight away is still read.
      this.#acquireReader()
        .then(() => {
          if (!this.#pending.has(id)) return; // aborted while connecting: never sent
          handedOff = true;
          this.#sent.add(id);
          return this.#post(record);
        })
        .catch((error) => fail(error, true));
    });
  }

  /**
   * Sends one record. When the send fails because the run has ended, this returns normally: the
   * reader then reads the output that is left and rejects whatever is still pending.
   */
  async #post(record: InRecord, resent = false): Promise<void> {
    if (this.#closed) throw this.#closed;
    try {
      await apiClientManager.clientOrThrow().sendInputStream(this.id, STREAM, record);
    } catch (error) {
      const status = (error as { status?: number }).status;
      if ((error as { code?: unknown }).code === NOT_A_SANDBOX) {
        throw this.#close(
          "This run is not a sandbox. Start one with sandboxes.create().",
          NOT_A_SANDBOX,
          error
        );
      }
      if (status === 403) {
        throw new SandboxError(
          "forbidden",
          `This credential cannot send commands to the sandbox. It needs the write:sandboxes:${this.id} scope.`,
          undefined,
          { cause: error }
        );
      }
      if (status === 404) {
        if (await this.#isMissing()) throw this.#close("The sandbox run was not found");
        // The run exists, so that answer was wrong. Nothing was appended, so send once more.
        if (resent) throw error;
        return this.#post(record, true);
      }
      // A 400 is the answer for a run that has ended, and also for a bad request.
      const run =
        status === 400
          ? await runs.retrieve(this.id, STATUS_CHECK).catch(() => undefined)
          : undefined;
      if (!run?.isCompleted) throw error;
      if (this.#endedWith !== undefined) return; // the reader is already reading what is left
      this.#endedWith = run.status;
      if (this.#reader) this.#reader.interrupt();
      else this.#close(`The sandbox run ended with status ${run.status}`);
    }
  }

  /** One request, to tell a run that does not exist from a single wrong answer. */
  #isMissing(): Promise<boolean> {
    return runs.retrieve(this.id, STATUS_CHECK).then(
      () => false,
      (error) => (error as { status?: number }).status === 404
    );
  }

  #close(
    message: string,
    code: SandboxErrorCode = "sandbox_closed",
    cause?: unknown
  ): SandboxError {
    this.#closed ??= new SandboxError(code, message, undefined, cause ? { cause } : undefined);
    this.#reader?.stop();
    for (const pending of [...this.#pending.values()]) pending.reject(this.#closed);
    return this.#closed;
  }

  #acquireReader(): Promise<void> {
    clearTimeout(this.#linger);
    this.#reader ??= this.#startReader();
    return this.#reader.ready;
  }

  #releaseReader() {
    if (this.#pending.size > 0) return;
    clearTimeout(this.#linger);
    // Back-to-back calls share one connection.
    this.#linger = setTimeout(() => {
      if (this.#pending.size > 0) return;
      this.#reader?.stop();
      this.#reader = undefined;
    }, READER_LINGER_MS);
    this.#linger.unref?.();
  }

  #startReader(): Reader {
    let stopped = false;
    /** The run was confirmed not to exist. */
    let missing = false;
    let window = new AbortController();
    let markReady!: () => void;
    let failReady!: (error: unknown) => void;
    const ready = new Promise<void>((resolve, reject) => {
      markReady = resolve;
      failReady = reject;
    });
    ready.catch(() => {});
    const reader: Reader = {
      ready,
      stop: () => {
        stopped = true;
        window.abort();
      },
      interrupt: () => window.abort(),
    };

    const apiClient = apiClientManager.clientOrThrow();
    const url = `${apiClient.baseUrl}/realtime/v1/streams/${this.id}/${encodeURIComponent(STREAM)}`;
    const branch = apiClientManager.branchName;
    let connections = 0;
    const fetchClient: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      headers.delete(SDK_CREDENTIAL_OPERATION_HEADER);
      headers.delete(SDK_CREDENTIAL_REASON_HEADER);
      for (const [key, value] of Object.entries(
        apiClient.getAuthenticationHeaders("fetchStream")
      )) {
        headers.set(key, value);
      }
      // Only the first connection starts at the end of the stream. A later one with no record
      // seen yet reads from the start, so nothing written after the first connection is skipped.
      if (connections++ > 0) headers.delete(STREAM_START_HEADER);
      const response = await fetch(input, { ...init, headers });
      // The server has fixed the read position by the time it answers.
      if (response.ok) markReady();
      return response;
    };

    const read = async () => {
      let cursor: string | undefined;
      let quietWindows = 0;
      let failedWindows = 0;
      let failedChecks = 0;
      while (!stopped) {
        const draining = this.#endedWith !== undefined;
        const windowSeconds = draining
          ? DRAIN_WINDOW_SECONDS
          : Math.min(OUTPUT_WINDOW_SECONDS * 2 ** quietWindows, MAX_OUTPUT_WINDOW_SECONDS);
        window = new AbortController();
        try {
          const subscription = new SSEStreamSubscription(url, {
            headers: branch ? { "x-trigger-branch": branch } : {},
            signal: window.signal,
            timeoutInSeconds: windowSeconds,
            // A connection that outlives its window by this much is dead.
            stallTimeoutMs: (windowSeconds + STALL_MARGIN_SECONDS) * 1000,
            maxStallRetries: 1,
            maxRetries: READER_MAX_RETRIES,
            lastEventId: cursor,
            from: "latest",
            fetchClient,
          });
          const stream = (await subscription.subscribe()) as unknown as AsyncIterable<{
            id: string;
            chunk: unknown;
          }>;
          for await (const part of stream) {
            cursor = part.id;
            quietWindows = 0;
            failedWindows = 0;
            this.#dispatch(parseRecord(part.chunk) as OutRecord);
          }
        } catch (error) {
          // The stream is unreachable. Keep going while the run can still be checked on.
          const status = (error as { status?: number }).status;
          // Not allowed does not change on a retry. Neither does a run that does not exist.
          if (status === 403) throw error;
          if (status === 404) {
            missing = await this.#isMissing();
            if (missing) throw error;
            await sleep(500);
          }
          if (!draining && ++failedWindows >= READER_MAX_FAILED_WINDOWS) throw error;
        }
        if (stopped || this.#closed) return;
        if (draining) {
          // The run ended, and the output it left has been read.
          this.#close(`The sandbox run ended with status ${this.#endedWith}`);
          return;
        }
        if (this.#endedWith !== undefined || this.#pending.size === 0) continue;

        // A whole window with no output while calls are pending: check on the run.
        quietWindows++;
        const run = await runs.retrieve(this.id, STATUS_CHECK).catch(() => undefined);
        if (!run) {
          if (++failedChecks < READER_MAX_FAILED_WINDOWS) continue;
          throw new Error("The sandbox's run could not be checked on");
        }
        failedChecks = 0;
        if (run.isCompleted) this.#endedWith ??= run.status;
        else if (run.status === "WAITING" && this.#sent.size > 0) {
          // Suspended with a call outstanding, so its wake was missed. Ask again.
          await this.#post({ t: "wake" }).catch(() => {});
        }
      }
    };

    read().catch((error) => {
      if (this.#reader === reader) this.#reader = undefined;
      if (stopped) return;
      const failure = missing
        ? this.#close("The sandbox run was not found")
        : (error as { status?: number }).status === 403
          ? new SandboxError(
              "forbidden",
              `This credential cannot read the sandbox's replies. It needs the read:runs:${this.id} scope.`,
              undefined,
              { cause: error }
            )
          : error;
      failReady(failure);
      for (const pending of [...this.#pending.values()]) pending.reject(failure);
    });
    return reader;
  }

  #dispatch(record: OutRecord) {
    if (record?.t === "closed") {
      if (record.reason === "boot_failed") {
        this.#close(`The sandbox failed to boot: ${record.message}`, "boot_failed");
      } else this.#close(`The sandbox closed (${record.reason})`);
    } else if (record?.t === "event" || record?.t === "result" || record?.t === "error") {
      this.#pending.get(record.id)?.onReply(record);
    }
  }
}

/** Splits chunks of output into lines. `end()` passes on a last line that has no line ending. */
function lineSplitter(onLine?: (line: string) => void) {
  let rest = "";
  return {
    /** Returns what each callback returned. */
    push(data: string): unknown[] {
      if (!onLine) return [];
      const parts = (rest + data).split("\n");
      rest = parts.pop()!;
      return parts.map((part) => observed(onLine(part.endsWith("\r") ? part.slice(0, -1) : part)));
    },
    end(): unknown[] {
      const last = rest;
      rest = "";
      return onLine && last ? [observed(onLine(last))] : [];
    },
  };
}

/** Marks a promise as handled. Whoever awaits it still sees it reject. */
function observed<T>(value: T): T {
  if (value instanceof Promise) value.catch(() => {});
  return value;
}

function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const CHUNK = 0x8000; // String.fromCharCode takes a limited number of arguments
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

function base64ToUtf8(base64: string): string {
  const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
}

/** A promise for the callbacks that returned one, so that an async callback can be awaited. */
function settled(returned: unknown[]): Promise<unknown> | undefined {
  const promises = returned.filter((value) => value instanceof Promise);
  return promises.length > 0 ? Promise.all(promises) : undefined;
}

function callRecord(name: string, input: unknown): InRecord {
  return { t: "call", v: PROTOCOL_VERSION, id: crypto.randomUUID(), name, input };
}

function parseRecord(chunk: unknown): unknown {
  if (typeof chunk !== "string") return chunk;
  try {
    return JSON.parse(chunk);
  } catch {
    return undefined;
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
// ─── defining and creating ──────────────────────────────────────────

type SandboxPolicy = Exclude<TaskOptions<string>["sandbox"], boolean | undefined>;

export type SandboxBootParams<TPayload> = {
  payload: TPayload;
  ctx: Context;
  /** Aborted when the run is cancelled or passes its `maxDuration`. */
  signal: AbortSignal;
};

export type DefineSandboxOptions<TIdentifier extends string, TPayload, C extends Commands> = Omit<
  TaskOptions<TIdentifier, TPayload, SandboxExit<C>>,
  "run" | "retry" | "sandbox"
> &
  Omit<ServeOptions<C>, "cwd" | "commands"> & {
    /**
     * Your own commands, called with `box.call(name, input)`. Annotate a command's `input`, and
     * its context as `CommandContext<Event>` when it emits events.
     */
    // Mapped over the inferred commands, so each command's parameters get a contextual type.
    commands?: { [K in keyof C]: C[K] & AnyCommand };
    /**
     * What the sandbox may reach: environment variables, API scopes and network. The `basic` scope
     * is always added, because the sandbox needs it to receive calls.
     */
    sandbox?: SandboxPolicy;
    /** Working directory for `exec` and for relative file paths. `onBoot` can override it. */
    cwd?: string;
    /**
     * Runs once, on the new machine, before any call is served. Calls sent in the meantime wait.
     * Return `{ cwd }` to set the working directory.
     */
    onBoot?: (
      params: SandboxBootParams<TPayload>
    ) => Promise<{ cwd?: string } | void> | { cwd?: string } | void;
  };

/** Without this, the first command would run and then fail the run when its reply is written. */
async function assertRepliesCanBeWritten(runId: string) {
  const { headers } = await apiClientManager.clientOrThrow().createStream(runId, "self", STREAM);
  if (!headers?.["x-s2-access-token"]) {
    throw new AbortTaskRunError(
      "Sandboxes need v2 realtime streams, and this run uses v1. Remove `v2RealtimeStreams: false` from your config, or configure S2 on a self-hosted instance."
    );
  }
}

/** Tells callers that are already waiting why the sandbox will never answer. */
async function reportBootFailure(runId: string, error: unknown) {
  const apiClient = apiClientManager.clientOrThrow();
  const out = new RunRecordWriter({
    createStream: () => apiClient.createStream(runId, "self", STREAM),
  });
  const closed: OutRecord = {
    t: "closed",
    reason: "boot_failed",
    message: (error instanceof Error ? error.message : String(error)).slice(
      0,
      MAX_ERROR_MESSAGE_CHARS
    ),
  };
  // The run fails with the boot error either way. This only makes callers see it sooner.
  await out
    .write(closed)
    .then(() => out.close())
    .catch(() => {});
}

function withBasicScope(policy: SandboxPolicy = {}): SandboxPolicy {
  const scopes = typeof policy.scopes === "string" ? [policy.scopes] : (policy.scopes ?? []);
  return { ...policy, scopes: [...new Set(["basic", ...scopes])] };
}

/**
 * Define a sandbox: a task that boots an isolated machine and then serves `exec`, file access and
 * your own commands until it is stopped. Start one with `sandboxes.create()`.
 */
function define<TIdentifier extends string, TPayload = void, C extends Commands = {}>(
  options: DefineSandboxOptions<TIdentifier, TPayload, C>
): Task<TIdentifier, TPayload, SandboxExit<C>> {
  const { onBoot, commands, cwd, idleTimeoutInSeconds, suspendTimeout, sandbox, ...taskOptions } =
    options;
  const reserved = BUILTIN_COMMAND_NAMES.find((name) => commands && Object.hasOwn(commands, name));
  if (reserved) {
    throw new Error(
      `Sandbox "${options.id}" cannot define a command named "${reserved}": the sandbox handle uses that name. Give it another name.`
    );
  }
  return createTask<TIdentifier, TPayload, SandboxExit<C>>({
    ...taskOptions,
    sandbox: withBasicScope(sandbox),
    // A retry would start on an empty machine. The run fails instead, and callers see it close.
    retry: { maxAttempts: 1 },
    run: async (payload, { ctx, signal }) => {
      if (ctx.attempt.number > 1) {
        // A retry starts on a new machine with an empty disk. Callers must see that as the end.
        throw new AbortTaskRunError(
          "A sandbox cannot be retried: the state of its machine was lost"
        );
      }
      await assertRepliesCanBeWritten(ctx.run.id);
      let booted: { cwd?: string } | void;
      try {
        booted = await onBoot?.({ payload, ctx, signal });
      } catch (error) {
        await reportBootFailure(ctx.run.id, error);
        throw error;
      }
      return serve({ commands, idleTimeoutInSeconds, suspendTimeout, cwd: booted?.cwd ?? cwd });
    },
  } as TaskOptions<TIdentifier, TPayload, SandboxExit<C>>);
}

/**
 * Start a sandbox and return a handle to it. The first call waits for the machine to boot.
 * `sandbox.id` is the id of its run: keep it to `connect()` again later.
 */
async function create<T extends AnySandboxTask>(
  task: T | TaskIdentifier<T>,
  payload: TaskPayload<T>,
  options?: TriggerOptions
): Promise<Sandbox<CommandsOf<T>>> {
  const id = typeof task === "string" ? task : task.id;
  const run = await trigger<AnyTask>(id, payload, options);
  return new Sandbox<CommandsOf<T>>(run.id);
}

export const sandboxes = {
  define,
  create,
  /**
   * A handle to a running sandbox, from the id of its run. This makes no request. Pass the sandbox
   * type to type its commands: `sandboxes.connect<typeof devbox>(id)`.
   */
  connect<T extends AnySandboxTask | Commands = Commands>(id: string): Sandbox<CommandsOf<T>> {
    return new Sandbox<CommandsOf<T>>(id);
  },
};
