import {
  encodeSessionRecordOutput,
  type IOPacket,
  SESSION_RECORD_OUTPUT_TYPE,
  type SessionRecordRef,
} from "@trigger.dev/core/v3";
import { parseWaitpointId } from "@trigger.dev/core/v3/isomorphic";
import type { Session } from "@trigger.dev/database";
import { tryCatch } from "@trigger.dev/core/utils";
import { nanoid } from "nanoid";
import type { AuthenticatedEnvironment } from "~/services/apiAuth.server";
import {
  processStreamWaitpointCompletionPacket,
  streamWaitpointOutputOffloads,
} from "~/runEngine/concerns/waitpointCompletionPacket.server";
import { logger } from "~/services/logger.server";
import { S2RealtimeStreams } from "~/services/realtime/s2realtimeStreams.server";
import {
  ensureRunForSession,
  reviveReusedRunIfEnded,
  SessionClosedError,
  type EnsureRunReason,
  type EnsureRunResult,
} from "~/services/realtime/sessionRunManager.server";
import { getRealtimeStreamInstance } from "~/services/realtime/v1StreamsGlobal.server";
import {
  addSessionStreamWaitpoint,
  claimSessionStreamPart,
  drainSessionStreamWaitpoints,
  releaseSessionStreamPart,
  type SessionStreamWaitpointOutputFormat,
} from "~/services/sessionStreamWaitpointCache.server";
import { engine } from "~/v3/runEngine.server";
import { completionGuard } from "~/v3/waitpointCompletionGuard.server";
import { ServiceValidationError } from "~/v3/services/common.server";
import { orgFlags } from "~/v3/featureFlags.server";

type SessionChannelIO = "out" | "in";

type InlineIOPacket = { data: string; dataType: string };

/**
 * An append's record output, for the waiters that opted in, with whether it stays inline on a
 * native store token. Encoded and measured once per append, so its waiters share both.
 */
export type SessionRecordOutput = { packet: InlineIOPacket; staysInline: boolean };

/** The record output of an append whose seq and part id are known; none otherwise. */
export function sessionRecordOutput(
  part: string,
  appended: SessionRecordRef | undefined
): SessionRecordOutput | undefined {
  if (!appended) return undefined;
  const data = encodeSessionRecordOutput(appended, part);
  return {
    packet: { data, dataType: SESSION_RECORD_OUTPUT_TYPE },
    staysInline: !streamWaitpointOutputOffloads(data),
  };
}

/**
 * The output a session waiter is completed with. A waiter that opted in gets the record format when
 * the append has one; everything else gets the raw body, byte for byte what waiters got before the
 * opt-in existed, since older SDKs read that output as the message itself.
 */
export function sessionWaiterOutput(
  part: string,
  record: SessionRecordOutput | undefined,
  outputFormat: SessionStreamWaitpointOutputFormat | undefined
): InlineIOPacket {
  if (outputFormat === "record" && record) return record.packet;
  return { data: part, dataType: "application/json" };
}

/**
 * The packet a native stream token completes with when the waitpoint store is on: the record
 * output, only while it stays inline, else `rawPacket()`, the raw body's packet (offloaded when
 * large), which waiters on one append share so the body uploads once. The SDK decodes the output
 * before importing any offloaded packet, so an offloaded record would buy nothing and leave a
 * stored object starting with the header line wherever that packet is handed out.
 */
export async function nativeSessionWaiterPacket(
  part: string,
  record: SessionRecordOutput | undefined,
  outputFormat: SessionStreamWaitpointOutputFormat | undefined,
  rawPacket: () => Promise<IOPacket>
): Promise<IOPacket> {
  const output = sessionWaiterOutput(part, record, outputFormat);
  const isInlineRecord = output.dataType === SESSION_RECORD_OUTPUT_TYPE && record?.staysInline;
  return isInlineRecord ? output : rawPacket();
}

/**
 * Fire any run-scoped waitpoints registered against a session channel, so a
 * suspended run wakes on the record that just landed. Best effort: a failure
 * here must not fail the append, because the record is durable in S2 and the
 * SSE tail still delivers it. Waitpoints are keyed on the canonical addressing
 * key the agent registered with via `sessions.open(...).in.wait()`, so writers
 * and readers converge regardless of which URL form they used.
 */
export async function completeSessionStreamWaitpoints(
  environment: AuthenticatedEnvironment,
  addressingKey: string,
  io: SessionChannelIO,
  part: string,
  /** The record's seq and part id; unknown (an append that wrote nothing) completes waiters raw. */
  appended: SessionRecordRef | undefined,
  context?: { origin: "playground" },
  // Injectable so tests can drive a real engine instead of the app singleton.
  runEngine: typeof engine = engine
): Promise<void> {
  const [drainError, drained] = await tryCatch(
    drainSessionStreamWaitpoints(environment.id, addressingKey, io)
  );
  const waitpointIds = drained?.ids;
  const outputFormatOf = (waitpointId: string) =>
    drained?.recordFormatIds.has(waitpointId) ? ("record" as const) : undefined;
  // Encoded once per append, and only when one of its waiters opted in.
  const record = waitpointIds?.some((waitpointId) => outputFormatOf(waitpointId) === "record")
    ? sessionRecordOutput(part, appended)
    : undefined;
  const outputFor = (waitpointId: string) =>
    sessionWaiterOutput(part, record, outputFormatOf(waitpointId));
  // A store token's registration is restored, opt-in included, so the next append retries it.
  const rearm = (waitpointId: string) =>
    addSessionStreamWaitpoint(environment.id, addressingKey, io, waitpointId, undefined, {
      outputFormat: outputFormatOf(waitpointId),
    });

  if (drainError) {
    logger.error("Failed to drain session stream waitpoints", {
      ...context,
      addressingKey,
      io,
      error: drainError,
    });
    return;
  }

  if (!waitpointIds || waitpointIds.length === 0) {
    return;
  }

  const [flagError, storeEnabled] = await tryCatch(
    runEngine.waitpointSystem.isWaitpointStoreEnabled(environment.organizationId)
  );
  if (flagError) {
    logger.error("Failed to resolve waitpoint store flag for session stream waitpoints", {
      ...context,
      addressingKey,
      io,
      error: flagError,
    });
  }

  // An unresolved flag takes the flag-off path, exactly as when the flag is off.
  if (flagError || !storeEnabled) {
    await Promise.all(
      waitpointIds.map(async (waitpointId) => {
        const output = outputFor(waitpointId);
        const [completeError] = await tryCatch(
          runEngine.completeWaitpoint({
            id: waitpointId,
            output: {
              value: output.data,
              type: output.dataType,
              isError: false,
            },
            ...completionGuard(orgFlags(environment.organization)),
          })
        );
        if (completeError) {
          logger.error("Failed to complete session stream waitpoint", {
            ...context,
            addressingKey,
            io,
            waitpointId,
            error: completeError,
          });
        }
      })
    );
    return;
  }

  // Native waiters share one packet of the raw body, so at most one upload. PG waiters keep the
  // inline packet.
  let rawNativePacket: Promise<IOPacket> | undefined;
  const nativePacketFor = (waitpointId: string) =>
    nativeSessionWaiterPacket(
      part,
      record,
      outputFormatOf(waitpointId),
      () =>
        (rawNativePacket ??= processStreamWaitpointCompletionPacket(waitpointId, part, environment))
    );

  await Promise.all(
    waitpointIds.map(async (waitpointId) => {
      const parsed = parseWaitpointId(waitpointId);
      const isNativeToken =
        parsed.format !== "legacy" && (parsed.type === "DATETIME" || parsed.type === "MANUAL");
      const [packetError, packet] = isNativeToken
        ? await tryCatch(nativePacketFor(waitpointId))
        : [undefined, outputFor(waitpointId)];
      if (isNativeToken && packetError) {
        // Offloading is new for native targets. Preserve their registration if it fails after drain.
        await rearm(waitpointId);
        logger.error("Failed to prepare session stream waitpoint output", {
          ...context,
          addressingKey,
          io,
          waitpointId,
          error: packetError,
        });
        return;
      }
      const [completeError] = await tryCatch(
        runEngine.completeWaitpoint({
          id: waitpointId,
          organizationId: environment.organizationId,
          // A Postgres token arms the guard; a store token re-arms its registration on failure.
          ...(isNativeToken
            ? { onlyIfPending: true }
            : completionGuard(orgFlags(environment.organization))),
          output: {
            value: packet!.data!,
            type: packet!.dataType,
            isError: false,
          },
        })
      );
      if (completeError) {
        // Re-arm so the next append retries, except a missing record, which no retry can complete.
        if (isNativeToken && completeError.name !== "WaitpointNotFoundError")
          await rearm(waitpointId);
        logger.error("Failed to complete session stream waitpoint", {
          ...context,
          addressingKey,
          io,
          waitpointId,
          error: completeError,
        });
      }
    })
  );
}

/**
 * Append one server-originated record to a session channel and wake anything
 * waiting on it. Unlike the client-facing append route there is no idempotency
 * claim: the server is the only writer of these records and the caller has
 * already made its own state change conditional.
 *
 * Returns false when the environment isn't on the S2 backend (session channels
 * don't exist there) or the append failed. Callers treat that as best effort.
 */
export async function appendServerSessionRecord({
  environment,
  session,
  addressingKey,
  io,
  part,
}: {
  environment: AuthenticatedEnvironment;
  session: { id: string; streamBasinName: string | null };
  addressingKey: string;
  io: SessionChannelIO;
  part: string;
}): Promise<boolean> {
  const realtimeStream = getRealtimeStreamInstance(environment, "v2", { session });

  if (!(realtimeStream instanceof S2RealtimeStreams)) {
    return false;
  }

  const partId = nanoid(7);
  const [appendError, seqNum] = await tryCatch(
    realtimeStream.appendPartToSessionStream(part, partId, addressingKey, io)
  );

  if (appendError) {
    logger.error("Failed to append server session record", {
      sessionId: session.id,
      addressingKey,
      io,
      error: appendError,
    });
    return false;
  }

  await completeSessionStreamWaitpoints(
    environment,
    addressingKey,
    io,
    part,
    appendedRecord(seqNum, partId)
  );
  return true;
}

type EnsureOutcome =
  | { ok: true; result: EnsureRunResult }
  /** `sessionClosed`: the run claim lost to a close, so there is no run to ensure. */
  | { ok: false; error: unknown; sessionClosed: boolean };

export type EnsureRunThenAppendResult =
  /** `seq` is undefined when another append already claimed `partId`. */
  | { ok: true; seq: number | undefined; ensure: EnsureOutcome }
  | { ok: false; kind: "unsupported_backend" }
  | { ok: false; kind: "rejected"; status: number; message: string; ensure: EnsureOutcome }
  | { ok: false; kind: "failed"; error: unknown; ensure: EnsureOutcome };

/**
 * Ensure the session has a live run, then append one record and wake its waiters. Outcomes are
 * returned, not thrown, so each caller picks its own policy.
 *
 * Ensure goes first: a revived run reads the record from the channel (continuations never carry
 * it in the payload), and a rejected append doesn't skip the ensure. A `partId` is claimed before
 * appending, so a retry appends nothing but still wakes waiters; a failed append releases it.
 */
export async function ensureRunThenAppend({
  session,
  environment,
  addressingKey,
  io,
  part,
  partId,
  reason,
}: {
  session: Pick<
    Session,
    | "id"
    | "friendlyId"
    | "externalId"
    | "taskIdentifier"
    | "triggerConfig"
    | "currentRunId"
    | "currentRunVersion"
    | "streamBasinName"
  >;
  environment: AuthenticatedEnvironment;
  addressingKey: string;
  io: SessionChannelIO;
  part: string;
  partId?: string;
  reason: EnsureRunReason;
}): Promise<EnsureRunThenAppendResult> {
  const realtimeStream = getRealtimeStreamInstance(environment, "v2", { session });

  if (!(realtimeStream instanceof S2RealtimeStreams)) {
    return { ok: false, kind: "unsupported_backend" };
  }

  const ensure = await ensureRun({ session, environment, reason });

  const wonClaim = partId
    ? await claimSessionStreamPart(environment.id, addressingKey, io, partId)
    : true;

  const recordId = partId ?? nanoid(7);
  let seq: number | undefined;
  if (wonClaim) {
    const [appendError, appendedSeq] = await tryCatch(
      realtimeStream.appendPartToSessionStream(part, recordId, addressingKey, io)
    );

    if (appendError) {
      if (partId) {
        await releaseSessionStreamPart(environment.id, addressingKey, io, partId);
      }
      if (appendError instanceof ServiceValidationError) {
        return {
          ok: false,
          kind: "rejected",
          status: appendError.status ?? 422,
          message: appendError.message,
          ensure,
        };
      }
      return { ok: false, kind: "failed", error: appendError, ensure };
    }

    seq = appendedSeq ?? undefined;
  }

  // An append that wrote no record (a lost claim) leaves `seq` unset, and the winner's own revive
  // carries the first seq. A reused run that ended is still replaced here, with no first seq: its
  // ownership of a turn-complete falls back to `sessionInSeq` (the tail read at trigger, or 0 for a
  // session's first run). A run this append started is left to the winner's recheck. With a seq,
  // the run the ensure returned is looked at again either way: one it started can end before the
  // record lands just as a reused one can.
  const settledEnsure: EnsureOutcome =
    io === "in" && ensure.ok
      ? {
          ok: true,
          result: await reviveReusedRunIfEnded({
            session,
            environment,
            reason,
            ensured: ensure.result,
            appendedSeq: seq,
          }),
        }
      : ensure;

  await completeSessionStreamWaitpoints(
    environment,
    addressingKey,
    io,
    part,
    appendedRecord(seq, recordId)
  );
  return { ok: true, seq, ensure: settledEnsure };
}

/**
 * The ref a waiter's record output carries: only a record whose seq and part id are both known,
 * since the SDK requires a non-empty id and an id-less record completes waiters raw. Every
 * completion site builds its ref here, so that rule has one home.
 */
export function appendedRecord(
  seqNum: number | null | undefined,
  id: string | undefined
): SessionRecordRef | undefined {
  return typeof seqNum === "number" && id ? { seqNum, id } : undefined;
}

async function ensureRun(
  params: Parameters<typeof ensureRunForSession>[0]
): Promise<EnsureOutcome> {
  const [error, result] = await tryCatch(ensureRunForSession(params));
  if (error) {
    return { ok: false, error, sessionClosed: error instanceof SessionClosedError };
  }
  return { ok: true, result };
}
