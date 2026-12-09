import { mockChatAgent, type MockChatAgentHarness } from "../src/v3/test/index.js";

import { getEventListeners } from "node:events";

import type { UIMessageChunk } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_EOF_RESUBSCRIBES } from "../src/v3/ai-shared.js";
import { createChatSessionClient, ParallelStreams } from "../src/v3/chat-session-server.js";
import type { ChatTransportEvent } from "../src/v3/chat.js";
import {
  afterQueuedWork,
  boundary,
  cursorlessBoundary,
  deltaRecord,
  nextDelta,
  scriptedServer,
  sessionClosedRecord,
  textDeltas,
  turn,
  turnStartMarker,
  userMessage,
} from "./helpers/scripted-out-server.js";
import { loopback } from "./helpers/session-loopback.js";
import { threePartAgent } from "./helpers/three-part-agent.js";

/**
 * A server client with several sends in flight: each send's `.out` stream reads its own
 * reply, and only the latest of them writes the session's cursor and turn flags. Against
 * the real `chat.agent` runtime joined by the loopback (the replies), and against a
 * scripted `fetch` override (the cases that need a record at a moment of the test's
 * choosing: the network boundary, not the code under test).
 */
describe("a server client's parallel streams", () => {
  let restore: () => void = () => {};
  const harnesses: MockChatAgentHarness[] = [];

  afterEach(async () => {
    restore();
    restore = () => {};
    await Promise.all(harnesses.splice(0).map((h) => h.close()));
    vi.restoreAllMocks();
  });

  const serve = (agent: { id: string }, options: Parameters<typeof loopback>[1] = {}) => {
    restore();
    const harness = mockChatAgent(agent, { chatId: `chat-${agent.id}` });
    harnesses.push(harness);
    const served = loopback(harness, options);
    restore = served.restore;
    return { chatId: harness.chatId, harness, state: served.state };
  };

  /**
   * A client whose requests reach `served` (through `fetch`, a test's wrapper of it, when
   * given) by the global `fetch`, as an app's with no `fetch` override: its sends look for
   * their turn's start there, which these tests drive.
   */
  const clientFor = (
    chatId: string,
    {
      served,
      fetch,
      ...options
    }: Partial<Parameters<typeof createChatSessionClient>[0]> & {
      served?: ReturnType<typeof scriptedServer>;
    } = {}
  ) => {
    if (fetch && !served) throw new Error("a test's `fetch` wraps the server it serves");
    served?.serveGlobally(fetch);
    return createChatSessionClient({
      chatId,
      task: "test-agent",
      accessToken: "tr_a",
      baseURL: "https://a.test",
      ...options,
    });
  };

  const restAfter = async (reader: ReadableStreamDefaultReader<UIMessageChunk>) => {
    const rest: string[] = [];
    for (let r = await reader.read(); !r.done; r = await reader.read()) {
      if (r.value.type === "text-delta") rest.push(r.value.delta);
    }
    return rest;
  };

  /** The message id each event of `type` names, in the order they were emitted. */
  const namedBy = (events: ChatTransportEvent[], type: ChatTransportEvent["type"]) =>
    events.flatMap((event) =>
      event.type === type ? [(event as { messageId?: string }).messageId] : []
    );

  /**
   * The message the client names for a reply no send of its own reads (an action's, which
   * starts no turn): the last turn send it credited. Read off the action stream's
   * `stream-connected`, which comes with its first record (`.out` seq `seq`), then the
   * stream is cancelled.
   */
  const namedForAction = async (
    client: ReturnType<typeof clientFor>,
    server: ReturnType<typeof scriptedServer>,
    events: ChatTransportEvent[],
    { chatId, seq }: { chatId: string; seq: number }
  ) => {
    const before = events.length;
    const connection = server.nextConnection();
    const action = (await client.send({ ...turn(chatId, "act"), source: "action" })).getReader();
    const reading = action.read().catch(() => undefined);
    await connection;
    server.append(chatId, [deltaRecord(seq, "act")]);
    await vi.waitFor(() =>
      expect(namedBy(events.slice(before), "stream-connected")).toHaveLength(1)
    );
    await action.cancel();
    await reading;
    return namedBy(events.slice(before), "stream-connected")[0];
  };

  /** A request whose response waits for `release`, and says when it is in flight (`reached`). */
  const heldRequest = () => {
    let reach!: () => void;
    let release!: () => void;
    const reached = new Promise<void>((resolve) => (reach = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    return { reach, reached, release, released };
  };

  /** The message id a `.in` append carries, when it carries a message. */
  const messageIdOf = (body: { payload?: unknown }) =>
    (body.payload as { message?: { id?: string } } | undefined)?.message?.id;

  /**
   * An earlier send that takes the latest place from a newer send's open stream and then gives
   * way. "one" (its caller's `abort`) is sent first, and "two" while "one"'s append is held:
   * "two" is acknowledged first (`.in` seq 1) and its stream opens. `landOne` lets "one" land
   * (seq 2), displacing "two"; `endOneInLookup` lands it and ends it during its turn-start
   * lookup, aborted while the lookup is held (after `inLookup` runs there) or failed (the
   * app's `baseURL` throwing for the lookup's `.out` read). `refuseAppend` answers an append
   * in the server's place.
   */
  const earlierSendDisplacing = async (
    chatId: string,
    refuseAppend: (messageId: string | undefined) => Response | undefined = () => undefined
  ) => {
    const one = heldRequest();
    const lookup = heldRequest();
    let holdLookup = false;
    let failNextOut = false;
    const server = scriptedServer({
      onAppend: async (body) => {
        const messageId = messageIdOf(body);
        if (messageId === "u-one") {
          one.reach();
          await one.released;
        }
        return refuseAppend(messageId);
      },
      onRecordsRead: () => {
        if (!holdLookup) return undefined;
        holdLookup = false;
        lookup.reach();
        return lookup.released;
      },
    });
    const abort = new AbortController();
    const client = clientFor(chatId, {
      served: server,
      baseURL: (ctx) => {
        if (failNextOut && ctx.endpoint === "out") {
          failNextOut = false;
          throw new Error("no .out for you");
        }
        return "https://a.test";
      },
    });

    const sendingOne = client.send(turn(chatId, "one", abort.signal));
    await one.reached;
    const newerConnection = server.nextConnection();
    const newer = await client.send(turn(chatId, "two"));
    await newerConnection;

    const endOneInLookup = async (
      endsAs: "aborted" | "failed",
      inLookup: () => unknown = () => {}
    ) => {
      if (endsAs === "aborted") {
        holdLookup = true;
        one.release();
        await lookup.reached;
        await inLookup();
        abort.abort();
        lookup.release();
        expect(await textDeltas(await sendingOne)).toEqual([]);
      } else {
        failNextOut = true;
        one.release();
        await expect(sendingOne).rejects.toThrow("no .out for you");
      }
    };
    return { client, server, newer, abort, sendingOne, landOne: one.release, endOneInLookup };
  };

  /**
   * Two sends that displace a reading stream in turn, each held in its turn-start lookup.
   * Sends "a", "c", "b" in that order; `.in` acknowledges "b" 1, "a" 2, "c" 3, so "a"
   * displaces "b" and "c" displaces "a". `bOut` is "b"'s `.out` connection, `aborts` the
   * callers' of "a" and "c", and `turnStarts` the session's resume point as "b" and "a" each
   * wrote it.
   */
  const sendsDisplacingInTurn = async (chatId: string) => {
    const appends = new Map([
      ["u-a", heldRequest()],
      ["u-c", heldRequest()],
    ]);
    const lookups = [heldRequest(), heldRequest()];
    let lookupsHeld = 0;
    let holdLookups = false;
    const server = scriptedServer({
      onAppend: async (body) => {
        const hold = appends.get(messageIdOf(body) ?? "");
        hold?.reach();
        await hold?.released;
        return undefined;
      },
      onRecordsRead: () => {
        if (!holdLookups) return undefined;
        const lookup = lookups[lookupsHeld++]!;
        lookup.reach();
        return lookup.released;
      },
    });
    const client = clientFor(chatId, { served: server });
    const aborts = { a: new AbortController(), c: new AbortController() };

    const sendingA = client.send(turn(chatId, "a", aborts.a.signal));
    await appends.get("u-a")!.reached;
    const sendingC = client.send(turn(chatId, "c", aborts.c.signal));
    await appends.get("u-c")!.reached;
    const bConnection = server.nextConnection();
    const b = await client.send(turn(chatId, "b"));
    const bOut = await bConnection;
    const bTurnStart = client.state.turnStart;
    holdLookups = true;
    appends.get("u-a")!.release();
    await lookups[0]!.reached;
    const aTurnStart = client.state.turnStart;
    appends.get("u-c")!.release();
    await lookups[1]!.reached;
    // A lookup's later pages, and every read after, are served as they come.
    holdLookups = false;

    return {
      client,
      server,
      b,
      bOut,
      aborts,
      sends: {
        a: { lookup: lookups[0]!, sending: sendingA },
        c: { lookup: lookups[1]!, sending: sendingC },
      },
      turnStarts: { b: bTurnStart, a: aTurnStart },
    };
  };

  // Catches: a newer send ending the stream of an earlier one, as the transport's
  // slot does. Each send's reader must go on to its own reply.
  it("keeps an earlier send's stream open when a newer send begins, and each reads its own reply", async () => {
    const { agent, gate } = threePartAgent("srv-parallel");
    const openOne = gate("one");
    const openTwo = gate("two");
    const { chatId } = serve(agent);
    const client = clientFor(chatId);
    await client.start();

    const first = (await client.send(turn(chatId, "one"))).getReader();
    expect(await nextDelta(first)).toBe("a:one");
    const second = await client.send(turn(chatId, "two"));
    openOne();
    openTwo();
    const [one, two] = await Promise.all([restAfter(first), textDeltas(second)]);

    expect(one).toEqual(["b:one", "c:one"]);
    expect(two).toEqual(["a:two", "b:two", "c:two"]);
  });

  // Catches: a stream that opens only as the latest send, or one that reads its reply only
  // while it is the latest: three sends in flight must each get their own.
  it("reads three concurrent sends' replies, each from its own stream", async () => {
    const { agent, gate } = threePartAgent("srv-three");
    const openers = [gate("one"), gate("two"), gate("three")];
    const { chatId, state } = serve(agent);
    const client = clientFor(chatId);
    await client.start();

    const first = (await client.send(turn(chatId, "one"))).getReader();
    expect(await nextDelta(first)).toBe("a:one");
    const second = await client.send(turn(chatId, "two"));
    const third = await client.send(turn(chatId, "three"));
    for (const open of openers) open();
    const [one, two, three] = await Promise.all([
      restAfter(first),
      textDeltas(second),
      textDeltas(third),
    ]);

    expect(one).toEqual(["b:one", "c:one"]);
    expect(two).toEqual(["a:two", "b:two", "c:two"]);
    expect(three).toEqual(["a:three", "b:three", "c:three"]);
    expect(state.openOuts).toBe(0);
  });

  // Catches: two readers on one session both writing its cursor and turn flags: an earlier
  // stream that is behind, reading its turn's tail after a newer turn's records have been
  // read, must not move the cursor back or end the newer turn's streaming.
  it("lets only the latest stream write the cursor and the streaming flag", async () => {
    const server = scriptedServer();
    const client = clientFor("chat-owner", { served: server });
    const firstConnection = server.nextConnection();
    const first = (await client.send(turn("chat-owner", "one"))).getReader();
    const one = await firstConnection;
    server.append("chat-owner", [turnStartMarker(1, 1), deltaRecord(2, "a")]);
    expect(await nextDelta(first)).toBe("a");
    expect(client.state.lastEventId).toBe("2");
    const secondConnection = server.nextConnection();
    const second = (await client.send(turn("chat-owner", "two"))).getReader();
    await secondConnection;

    one.lag();
    server.append("chat-owner", [
      deltaRecord(3, "b"),
      boundary(4, 1),
      turnStartMarker(5, 2),
      deltaRecord(6, "x"),
    ]);
    expect(await nextDelta(second)).toBe("x");
    expect(client.state.lastEventId).toBe("6");
    one.catchUp();
    expect(await nextDelta(first)).toBe("b");
    expect((await first.read()).done).toBe(true);

    expect(client.state.lastEventId).toBe("6");
    expect(client.state.isStreaming).toBe(true);
    await second.cancel();
  });

  // Catches: an earlier stream that is still reading after the newer turn ended setting
  // the session's turn start, which the next save would persist in place of its cursor.
  it("keeps an earlier stream from starting a turn on a session whose latest turn has ended", async () => {
    const server = scriptedServer();
    const client = clientFor("chat-late", { served: server });
    const firstConnection = server.nextConnection();
    const first = (await client.send(turn("chat-late", "one"))).getReader();
    const one = await firstConnection;
    server.append("chat-late", [turnStartMarker(1, 1), deltaRecord(2, "a")]);
    await nextDelta(first);
    const secondConnection = server.nextConnection();
    const second = (await client.send(turn("chat-late", "two"))).getReader();
    await secondConnection;
    one.lag();
    server.append("chat-late", [
      deltaRecord(3, "late"),
      boundary(4, 1),
      turnStartMarker(5, 2),
      deltaRecord(6, "x"),
      boundary(7, 2),
    ]);
    expect(await restAfter(second)).toEqual(["x"]);
    expect(client.state.turnStart).toBeUndefined();

    one.catchUp();
    expect(await nextDelta(first)).toBe("late");

    expect(client.state.turnStart).toBeUndefined();
    await first.cancel();
  });

  // Catches: a stream that resumes after its connection dropped from the session's cursor,
  // which another stream owns, instead of from the position it read to itself.
  it("resumes a stream that is not the latest from its own read position", async () => {
    const server = scriptedServer();
    const client = clientFor("chat-resume", { served: server });
    const firstConnection = server.nextConnection();
    const first = (await client.send(turn("chat-resume", "one"))).getReader();
    const one = await firstConnection;
    server.append("chat-resume", [turnStartMarker(1, 1), deltaRecord(2, "a")]);
    await nextDelta(first);
    await client.send(turn("chat-resume", "two"));
    server.append("chat-resume", [deltaRecord(3, "b")]);
    await nextDelta(first);
    expect(client.state.lastEventId).toBe("2");

    const reconnected = server.nextConnection();
    one.end();

    expect((await reconnected).headers.get("last-event-id")).toBe("3");
    await first.cancel();
  });

  // Catches: an earlier stream that holds its chunks until a boundary (it replaced an
  // unfinished turn) moving the cursor when it places them, after a newer send has
  // taken the session over and read on: its connection is the one that is behind.
  it("keeps a holding stream that a newer send replaced from moving the cursor when it places its chunks", async () => {
    const server = scriptedServer();
    const client = clientFor("chat-hold", { served: server });
    const firstConnection = server.nextConnection();
    const first = (await client.send(turn("chat-hold", "one"))).getReader();
    await firstConnection;
    server.append("chat-hold", [turnStartMarker(1, 1), deltaRecord(2, "a")]);
    await nextDelta(first);
    const secondConnection = server.nextConnection();
    const second = (await client.send(turn("chat-hold", "two"))).getReader();
    const two = await secondConnection;
    const thirdConnection = server.nextConnection();
    const third = (await client.send(turn("chat-hold", "three"))).getReader();
    await thirdConnection;
    two.lag();
    server.append("chat-hold", [
      deltaRecord(3, "b"),
      boundary(4, 1),
      turnStartMarker(5, 2),
      deltaRecord(6, "x"),
      boundary(7, 2),
    ]);
    // The third send's stream read through them: the cursor is past the second's boundary.
    await afterQueuedWork();
    expect(client.state.lastEventId).toBe("7");

    // Mid-way: it has read the earlier turn's boundary, and the cursor is still the third's.
    two.readThrough(4);
    await afterQueuedWork();
    expect(client.state.lastEventId).toBe("7");
    two.catchUp();
    expect(await restAfter(second)).toEqual(["x"]);

    expect(client.state.lastEventId).toBe("7");
    expect(client.state.isStreaming).toBe(true);
    await Promise.all([first.cancel(), third.cancel()]);
  });

  describe("a stream a newer send replaced, under a stop gate it still reads through", () => {
    /**
     * A stop arms the gate for the turn of `.in` seq 1, then two sends follow: the second
     * stream (`.in` seq 3) is replaced by the third (seq 4) while the gate is still armed,
     * and goes on reading it. The stop's own append takes seq 2.
     */
    async function replacedUnderStopGate(chatId: string) {
      const server = scriptedServer();
      const client = clientFor(chatId, { served: server });
      await client.send(turn(chatId, "one"));
      await client.stop();
      const secondConnection = server.nextConnection();
      const second = (await client.send(turn(chatId, "two"))).getReader();
      const two = await secondConnection;
      const thirdConnection = server.nextConnection();
      const third = (await client.send(turn(chatId, "three"))).getReader();
      const three = await thirdConnection;
      expect(client.state.skipToTurnComplete).toBe(true);
      return { server, client, two, three, second, third };
    }

    // Catches: a stream that is not the latest clearing the session's record of the stop
    // when it passes the stopped turn's boundary, while the latest stream, behind it, has
    // not: the session would say nothing is gated while its own stream still is.
    it("keeps the session's gate armed until the latest stream has passed the stopped turn's boundary", async () => {
      const { server, client, three, second, third } =
        await replacedUnderStopGate("chat-gate-pass");
      three.lag();

      server.append("chat-gate-pass", [deltaRecord(1, "tail"), boundary(2, 1)]);
      await afterQueuedWork();
      expect(client.state.skipToTurnComplete).toBe(true);

      three.catchUp();
      await afterQueuedWork();
      expect(client.state.skipToTurnComplete).toBe(false);
      await Promise.all([second.cancel(), third.cancel()]);
    });

    // Catches: the replaced stream, when the stopped turn's boundary reaches it after the
    // newer stream has read through the whole of the turn after it, setting a resume point
    // on a session whose turn has ended.
    it("leaves the newer turn's resume point alone when the gate's boundary ends the stopped turn", async () => {
      const { server, client, two, second, third } = await replacedUnderStopGate("chat-gate-end");
      two.lag();

      server.append("chat-gate-end", [
        deltaRecord(1, "tail"),
        boundary(2, 1),
        turnStartMarker(3, 3),
        deltaRecord(4, "x"),
        boundary(5, 3),
        turnStartMarker(6, 4),
        deltaRecord(7, "y"),
        boundary(8, 4),
      ]);
      expect(await restAfter(third)).toEqual(["y"]);
      expect(client.state.turnStart).toBeUndefined();
      two.catchUp();
      expect(await restAfter(second)).toEqual(["x"]);

      expect(client.state.turnStart).toBeUndefined();
    });

    // Catches: the replaced stream, finding its own turn's output swallowed by the gate,
    // ending the newer turn: clearing its streaming flag and its `.in` seq.
    it("leaves the newer turn outstanding when its own output was lost to the gate", async () => {
      const { server, client, second, third } = await replacedUnderStopGate("chat-gate-lost");

      server.append("chat-gate-lost", [turnStartMarker(1, 3), deltaRecord(2, "x"), boundary(3, 3)]);
      await expect(second.read()).rejects.toThrow("output was lost");

      expect(client.state.isStreaming).toBe(true);
      expect(client.state.activeInputSeq).toBe(4);
      await third.cancel();
    });
  });

  // Catches: a replaced stream that reads the turn it answered back, once that turn's
  // boundary shows it did, moving the cursor under the newer send.
  it("keeps a stream a newer send replaced from moving the cursor when it reads its turn back", async () => {
    // The first send is `.in` seq 2: seq 1 is a message from before it.
    const server = scriptedServer({ firstSeq: 2 });
    const client = clientFor("chat-readback", { served: server });
    const firstConnection = server.nextConnection();
    const first = (await client.send(turn("chat-readback", "one"))).getReader();
    await firstConnection;
    const secondConnection = server.nextConnection();
    await client.send(turn("chat-readback", "two"));
    (await secondConnection).lag();
    expect(client.state.lastEventId).toBeUndefined();

    // A turn marked for the earlier message (seq 1) that closes at this send's own (seq 2)
    // after all: the stream drops it as another's, and reads it back once the boundary shows
    // it was its.
    server.append("chat-readback", [
      turnStartMarker(1, 1),
      deltaRecord(2, "answer"),
      boundary(3, 2),
    ]);

    expect(await nextDelta(first)).toBe("answer");
    expect(client.state.lastEventId).toBeUndefined();
    await first.cancel();
  });

  // Catches: a replaced stream that holds its chunks until a boundary, and gets its turn
  // started by a marker, moving the cursor as it delivers them live.
  it("keeps a holding stream a newer send replaced from moving the cursor as it delivers its turn live", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const server = scriptedServer({ recordsStatus: 404 });
    const client = clientFor("chat-live", { served: server });
    const firstConnection = server.nextConnection();
    const first = (await client.send(turn("chat-live", "one"))).getReader();
    await firstConnection;
    const secondConnection = server.nextConnection();
    await client.send(turn("chat-live", "two"));
    (await secondConnection).lag();

    server.append("chat-live", [turnStartMarker(1, 1), deltaRecord(2, "live")]);

    expect(await nextDelta(first)).toBe("live");
    expect(client.state.lastEventId).toBeUndefined();
    await first.cancel();
  });

  // Catches: a replaced stream that holds its chunks, closing an earlier turn that its own
  // send's message follows, moving the resume point the newer send saved.
  it("keeps a holding stream a newer send replaced from moving the turn's resume point when it passes an earlier turn", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const server = scriptedServer({ recordsStatus: 404 });
    const client = clientFor("chat-earlier", { served: server });
    const firstConnection = server.nextConnection();
    const first = (await client.send(turn("chat-earlier", "one"))).getReader();
    await firstConnection;
    const secondConnection = server.nextConnection();
    const second = (await client.send(turn("chat-earlier", "two"))).getReader();
    (await secondConnection).lag();
    const resumePoint = client.state.turnStart;
    expect(resumePoint).toBeDefined();

    server.append("chat-earlier", [boundary(3, 0), boundary(4, 1)]);
    expect((await first.read()).done).toBe(true);

    expect(client.state.turnStart).toBe(resumePoint);
    await second.cancel();
  });

  // Catches: a stream deciding it is the latest before the `.out/records` read-back it awaits
  // and acting on that after it: a newer send that took the session during the read would then
  // have its cursor moved and its turn ended by the older stream's.
  it("keeps a stream a newer send replaced during its read-back from moving the cursor or ending the newer turn", async () => {
    let release!: () => void;
    const readBackGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // The first read is the send's turn-start lookup; the second is the read-back.
    // The first send is `.in` seq 2 (seq 1 is a message from before it), the second seq 3.
    // The second connection is behind from the start, so the newer stream writes nothing
    // while the test looks: what moves the cursor can only be the earlier stream.
    let connects = 0;
    const server = scriptedServer({
      firstSeq: 2,
      onRecordsRead: (call) => (call === 2 ? readBackGate : undefined),
      onConnect: (connection) => {
        if (++connects === 2) connection.lag();
      },
    });
    const client = clientFor("chat-during-readback", { served: server });
    const firstConnection = server.nextConnection();
    const first = (await client.send(turn("chat-during-readback", "one"))).getReader();
    await firstConnection;
    server.append("chat-during-readback", [
      turnStartMarker(1, 1),
      deltaRecord(2, "answer"),
      boundary(3, 2),
    ]);
    await afterQueuedWork();
    const secondConnection = server.nextConnection();
    const second = (await client.send(turn("chat-during-readback", "two"))).getReader();
    await secondConnection;
    expect(client.state.lastEventId).toBe("2");

    release();
    expect(await nextDelta(first)).toBe("answer");

    expect(client.state.lastEventId).toBe("2");
    expect(client.state.isStreaming).toBe(true);
    expect(client.state.activeInputSeq).toBe(3);
    await Promise.all([first.cancel(), second.cancel()]);
  });

  // Catches: a holding stream whose connection ends settled with no boundary placing its
  // chunks as if it were the latest, when a newer send took the session after its last record.
  it("keeps a holding stream a newer send replaced from moving the cursor when its connection ends settled", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let connections = 0;
    const server = scriptedServer({
      recordsStatus: 404,
      onConnect: (connection) => {
        if (++connections === 1) connection.settled();
      },
    });
    const client = clientFor("chat-settled-end", { served: server });
    const firstConnection = server.nextConnection();
    const first = (await client.send(turn("chat-settled-end", "one"))).getReader();
    const one = await firstConnection;
    server.append("chat-settled-end", [deltaRecord(1, "a")]);
    await afterQueuedWork();
    const secondConnection = server.nextConnection();
    const second = (await client.send(turn("chat-settled-end", "two"))).getReader();
    (await secondConnection).lag();

    one.end();
    expect(await nextDelta(first)).toBe("a");

    expect(client.state.lastEventId).toBeUndefined();
    await second.cancel();
  });

  // Catches: aborting an earlier send while a newer send's stream holds the chat writing a
  // stop. A stop names no turn, so the agent stops the one running, the newer send's: its
  // reply is cut short and reads as complete. Also: the abort arming the stop gate with the
  // newer turn's seq, so the newer reply is thrown away. "a"'s reader is behind its own
  // boundary when its caller aborts; with every reader behind, nothing the client has read
  // says "b"'s turn runs, so a rule built on read progress (markers, boundaries) fails it.
  // The cost, as with a transport's newer send: "a"'s own turn runs to its end unread.
  it.each(["its own reader", "every reader"] as const)(
    "writes no stop for an earlier send aborted while %s is behind its boundary and the newer turn runs",
    async (behind) => {
      const chatId = `chat-abort-earlier-${behind.split(" ")[0]}`;
      const appended: string[] = [];
      const server = scriptedServer({
        onAppend: (body) => {
          appended.push(body.kind);
          return undefined;
        },
      });
      const client = clientFor(chatId, { served: server });
      const abort = new AbortController();
      const aConnection = server.nextConnection();
      const a = (await client.send(turn(chatId, "a", abort.signal))).getReader();
      const one = await aConnection;
      server.append(chatId, [turnStartMarker(1, 1), deltaRecord(2, "a1")]);
      expect(await nextDelta(a)).toBe("a1");
      const bConnection = server.nextConnection();
      const b = (await client.send(turn(chatId, "b"))).getReader();
      const two = await bConnection;
      await afterQueuedWork();
      one.lag();
      if (behind === "every reader") two.lag();
      // "a"'s turn ends on the agent; "b"'s starts and is generating.
      server.append(chatId, [
        deltaRecord(3, "a2"),
        boundary(4, 1),
        turnStartMarker(5, 2),
        deltaRecord(6, "b1"),
      ]);
      if (behind === "its own reader") expect(await nextDelta(b)).toBe("b1");

      abort.abort();
      await afterQueuedWork();

      expect(appended).toEqual(["message", "message"]);
      expect(await restAfter(a)).toEqual([]);
      if (behind === "every reader") {
        two.catchUp();
        expect(await nextDelta(b)).toBe("b1");
      }
      server.append(chatId, [deltaRecord(7, "b2"), boundary(8, 2)]);
      expect(await restAfter(b)).toEqual(["b2"]);
      expect(client.state.skipToTurnComplete).toBeFalsy();
      expect(appended).toEqual(["message", "message"]);
    }
  );

  // characterization: the stop side of the rule above, which the base already writes. A newer
  // send that registered and then failed in its lookup hands the latest place back to the
  // earlier stream, still reading: its turn is the one running, and its abort's stop is owed.
  it("writes the stop for an earlier send aborted after a newer send that displaced it handed the latest place back", async () => {
    const chatId = "chat-abort-after-hand-back";
    const appended: string[] = [];
    const server = scriptedServer({
      onAppend: (body) => {
        appended.push(body.kind);
        return undefined;
      },
    });
    let failNextOut = false;
    const client = clientFor(chatId, {
      served: server,
      baseURL: (ctx) => {
        if (failNextOut && ctx.endpoint === "out") {
          failNextOut = false;
          throw new Error("no .out for you");
        }
        return "https://a.test";
      },
    });
    const abort = new AbortController();
    const aConnection = server.nextConnection();
    const a = (await client.send(turn(chatId, "a", abort.signal))).getReader();
    await aConnection;
    server.append(chatId, [turnStartMarker(1, 1), deltaRecord(2, "a1")]);
    expect(await nextDelta(a)).toBe("a1");
    failNextOut = true;
    await expect(client.send(turn(chatId, "b"))).rejects.toThrow("no .out for you");

    abort.abort();
    await afterQueuedWork();

    expect(appended).toEqual(["message", "message", "stop"]);
    expect(client.state.skipToTurnComplete).toBe(true);
    expect(await restAfter(a)).toEqual([]);
  });

  // Catches: aborting the newer send arming a gate that the earlier stream, still reading
  // its own turn, then waits behind: its reply would be dropped up to a boundary that is
  // not its own. The gate belongs to the streams that begin after the stop.
  it("keeps an aborted newer send from stalling the earlier stream", async () => {
    const server = scriptedServer();
    const client = clientFor("chat-abort-newer", { served: server });
    const firstConnection = server.nextConnection();
    const first = (await client.send(turn("chat-abort-newer", "one"))).getReader();
    await firstConnection;
    server.append("chat-abort-newer", [turnStartMarker(1, 1), deltaRecord(2, "a")]);
    expect(await nextDelta(first)).toBe("a");
    const abort = new AbortController();
    await client.send(turn("chat-abort-newer", "two", abort.signal));

    abort.abort();
    await afterQueuedWork();
    server.append("chat-abort-newer", [deltaRecord(3, "b"), boundary(4, 1)]);

    expect(await nextDelta(first)).toBe("b");
    expect((await first.read()).done).toBe(true);
  });

  // Removed: "characterization: a close from the first-chunk handler of a held turn still
  // places the cursor". `close()` awaits its append before it ends any stream, so a close
  // started from the handler can no longer land between the ownership read and the cursor
  // write: the case passed whatever order the stream read ownership in, and pinned nothing.

  // Catches: an earlier send's `onSettled` never firing because a newer send began: its
  // own turn's boundary settles it, whoever the latest stream is.
  it("settles an earlier send's own turn when its boundary arrives", async () => {
    const server = scriptedServer();
    const client = clientFor("chat-settle", { served: server });
    const settled: number[] = [];
    const firstConnection = server.nextConnection();
    const first = (
      await client.send({
        ...turn("chat-settle", "one"),
        onSettled: ({ inputSeq }) => settled.push(inputSeq),
      })
    ).getReader();
    await firstConnection;
    const second = (await client.send(turn("chat-settle", "two"))).getReader();

    server.append("chat-settle", [deltaRecord(1, "a"), boundary(2, 1)]);
    expect(await nextDelta(first)).toBe("a");
    expect((await first.read()).done).toBe(true);

    expect(settled).toEqual([1]);
    await second.cancel();
  });

  /**
   * Class: a stream's decision about its own turn, read from what the latest stream owns.
   * An earlier send A and a newer send B are open, B's turn runs to its end on B's
   * connection (which clears the session's streaming flag and `.in` seq), and only then
   * does A's own turn come up: A must still act as a stream whose turn is outstanding.
   */
  describe("an earlier stream whose own turn is outstanding after the newer turn has ended", () => {
    /**
     * A has read records 1 and 2 (its turn is `.in` seq 1), and its connection is behind
     * from there: the log goes on with the rest of A's turn (3, 4), then B's whole turn
     * (5 to 7), which B's connection reads to its end.
     */
    async function afterNewerTurnEnded(
      chatId: string,
      options: {
        onEvent?: (event: ChatTransportEvent) => void;
        abort?: AbortController;
        onSettled?: (settled: { inputSeq: number }) => void;
        onAppend?: (body: { kind: string }) => undefined;
      } = {}
    ) {
      // A connection that opens from here on is behind from the start (a network that
      // keeps dropping, before it delivers anything).
      let newConnectionsLag = false;
      const server = scriptedServer({
        onAppend: options.onAppend,
        onConnect: (connection) => {
          if (newConnectionsLag) connection.lag();
        },
      });
      const client = clientFor(chatId, { served: server, onEvent: options.onEvent });
      const firstConnection = server.nextConnection();
      const first = (
        await client.send({
          ...turn(chatId, "one", options.abort?.signal),
          onSettled: options.onSettled,
        })
      ).getReader();
      const one = await firstConnection;
      server.append(chatId, [deltaRecord(1, "a"), deltaRecord(2, "b")]);
      expect(await nextDelta(first)).toBe("a");
      expect(await nextDelta(first)).toBe("b");
      const secondConnection = server.nextConnection();
      const second = (await client.send(turn(chatId, "two"))).getReader();
      await secondConnection;
      one.lag();
      server.append(chatId, [
        deltaRecord(3, "c"),
        boundary(4, 1),
        turnStartMarker(5, 2),
        deltaRecord(6, "x"),
        boundary(7, 2),
      ]);
      expect(await nextDelta(second)).toBe("x");
      expect((await second.read()).done).toBe(true);
      expect(client.state.isStreaming).toBe(false);
      return {
        server,
        client,
        first,
        one,
        lagNewConnections: () => {
          newConnectionsLag = true;
        },
      };
    }

    // Catches: a stream that ends before its own turn did, reading "my turn is outstanding"
    // from the session's streaming flag, which the newer turn's end cleared: it closed
    // with no error and no new connection, and its caller read a cut reply as complete.
    it("reconnects from its own position, delivers its tail and settles", async () => {
      const settled: number[] = [];
      const { server, first, one } = await afterNewerTurnEnded("chat-tail", {
        onSettled: ({ inputSeq }) => settled.push(inputSeq),
      });
      const reconnected = server.nextConnection();
      const tail = nextDelta(first).then(
        (delta) => `delta:${delta}`,
        () => "closed"
      );
      one.end();

      const outcome = await Promise.race([reconnected.then(() => "reconnected"), tail]);

      expect(outcome).toBe("reconnected");
      const connection = await reconnected;
      expect(connection.headers.get("last-event-id")).toBe("2");
      expect(await tail).toBe("delta:c");
      expect((await first.read()).done).toBe(true);
      expect(settled).toEqual([1]);
    });

    // Catches: a stream a newer send registered after writing a stop for its abort once that
    // newer stream has ended. A's own boundary is already in the log (B read it), so no turn
    // of A's runs, and a stop names no turn: the agent applies it to whichever turn runs.
    it("writes no stop for its abort", async () => {
      const appended: string[] = [];
      const abort = new AbortController();
      await afterNewerTurnEnded("chat-abort-tail", {
        abort,
        onAppend: (body) => {
          appended.push(body.kind);
          return undefined;
        },
      });

      abort.abort();
      await afterQueuedWork();

      expect(appended).toEqual(["message", "message"]);
    });

    // Catches: an earlier stream whose connection keeps dropping before its own boundary
    // reading "turn outstanding" from the session's streaming flag, which the newer turn's
    // end cleared: it would close with no error once the resubscribes ran out, and its
    // caller would read the cut reply as complete.
    it("fails with the reconnect budget error when its connection keeps dropping", async () => {
      const events: ChatTransportEvent[] = [];
      const settled: number[] = [];
      const { server, first, one, lagNewConnections } = await afterNewerTurnEnded("chat-budget", {
        onEvent: (event) => events.push(event),
        onSettled: ({ inputSeq }) => settled.push(inputSeq),
      });
      lagNewConnections();
      // Only the resubscribe backoff is a timer worth faking.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const failure = expect(first.read()).rejects.toThrow(/reconnect budget exhausted/);
        one.end();
        for (let attempt = 0; attempt < MAX_EOF_RESUBSCRIBES; attempt++) {
          const reconnected = server.nextConnection();
          await vi.advanceTimersByTimeAsync(5_000);
          (await reconnected).end();
        }
        await failure;
      } finally {
        vi.useRealTimers();
      }

      const errors = events.filter((event) => event.type === "stream-error");
      expect(errors.map((e) => (e as { error: Error }).error.message)).toEqual([
        "Chat stream ended before the turn completed (reconnect budget exhausted).",
      ]);
      expect(settled).toEqual([]);
    });
  });

  // Catches: a send made while an earlier send's stream reads on taking that send's unmarked
  // reply as its own, or the earlier stream taking the newer reply. The agent marks no turn
  // start and nothing is on `.out` when the newer send looks: as `AgentChat` documents for
  // parallel sends, each stream carries exactly its own send's reply, through the global `fetch`
  // and through an override. Each send looks for its turn's start through the route its stream
  // reads by, with the client's captured key.
  it.each(["the global fetch", "a fetch override"] as const)(
    "reads each of two concurrent sends' replies from an agent that marks no turn start, through %s",
    async (route) => {
      const server = scriptedServer();
      const client =
        route === "the global fetch"
          ? clientFor("chat-unmarked", { served: server })
          : createChatSessionClient({
              chatId: "chat-unmarked",
              task: "test-agent",
              accessToken: "tr_a",
              baseURL: "https://a.test",
              fetch: server.fetch,
            });
      const firstConnection = server.nextConnection();
      const first = await client.send(turn("chat-unmarked", "one"));
      await firstConnection;
      const secondConnection = server.nextConnection();
      const second = await client.send(turn("chat-unmarked", "two"));
      await secondConnection;
      server.append("chat-unmarked", [
        deltaRecord(1, "one"),
        boundary(2, 1),
        deltaRecord(3, "two"),
        boundary(4, 2),
      ]);

      expect(await Promise.all([textDeltas(first), textDeltas(second)])).toEqual([
        ["one"],
        ["two"],
      ]);
      const lookups = server.requests.filter((r) => r.url.includes("/out/records"));
      expect(lookups.map((r) => r.authorization)).toEqual(["Bearer tr_a", "Bearer tr_a"]);
    }
  );

  // Catches: a stream that runs out of reconnects settling, or dropping, what another open
  // stream holds. Each delivers its own held part ahead of its error (`AgentChat`'s rule);
  // the other reads on and gets its own reply once a boundary says whose the held part was.
  it("delivers only its own held chunks at the reconnect budget, and leaves another stream's hold alone", async () => {
    const chatId = "chat-budget-two";
    let newConnectionsLag = false;
    const server = scriptedServer({
      firstSeq: 3,
      onConnect: (connection) => {
        if (newConnectionsLag) connection.lag();
      },
    });
    // Restored at a cursor it read no boundary at: both sends hold what no marker claims.
    const client = clientFor(chatId, {
      served: server,
      session: { publicAccessToken: "", lastEventId: "10", isStreaming: false },
    });
    const firstConnection = server.nextConnection();
    const first = (await client.send(turn(chatId, "one"))).getReader();
    const one = await firstConnection;
    // Read while it is the latest stream, so the record is in the first stream's own read
    // position when the second send takes the session over.
    server.append(chatId, [deltaRecord(11, "part one")]);
    await afterQueuedWork();
    const secondConnection = server.nextConnection();
    const second = await client.send(turn(chatId, "two"));
    await secondConnection;
    await afterQueuedWork();
    const readFirst = (async () => {
      const deltas: string[] = [];
      try {
        for (let r = await first.read(); !r.done; r = await first.read()) {
          if (r.value.type === "text-delta") deltas.push(r.value.delta);
        }
        return { deltas, error: undefined };
      } catch (error) {
        return { deltas, error: (error as Error).message };
      }
    })();

    newConnectionsLag = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      one.end();
      for (let attempt = 0; attempt < MAX_EOF_RESUBSCRIBES; attempt++) {
        const reconnected = server.nextConnection();
        await vi.advanceTimersByTimeAsync(5_000);
        (await reconnected).end();
      }
      expect(await readFirst).toEqual({
        deltas: ["part one"],
        error: expect.stringMatching(/reconnect budget exhausted/),
      });
      // The session's cursor is the latest stream's, which still holds from where it began.
      expect(client.state.lastEventId).toBe("10");
    } finally {
      vi.useRealTimers();
    }
    server.append(chatId, [boundary(12, 3), deltaRecord(13, "two"), boundary(14, 4)]);

    expect(await textDeltas(second)).toEqual(["two"]);
  });

  // Catches: a close the client learns of ending a stream whose own turn is still open.
  // The running turn carries the close on its own boundary, so the stream reconnects for
  // its tail and that boundary; a stream that stopped on `closed` would cut the reply with
  // no error.
  it("reconnects after a close the client learned of, and reads its own turn's end", async () => {
    const server = scriptedServer();
    const client = clientFor("chat-closed", { served: server });
    const firstConnection = server.nextConnection();
    const reader = (await client.send(turn("chat-closed", "one"))).getReader();
    const one = await firstConnection;
    server.append("chat-closed", [deltaRecord(1, "a")]);
    expect(await nextDelta(reader)).toBe("a");

    client.markClosed("elsewhere", "append");
    const reconnected = server.nextConnection();
    one.end();
    const connection = await reconnected;
    server.append("chat-closed", [deltaRecord(2, "b"), boundary(3, 1)]);

    expect(connection.headers.get("last-event-id")).toBe("1");
    expect(await restAfter(reader)).toEqual(["b"]);
  });

  // Catches: aborting the latest send, its own turn still open, after the client learned of a
  // close (a steer refused 409 `session_closed`) arming the stop gate on the closed session.
  // The close cleared the session's turn fields (no turn or stop gate outstanding), and no
  // stop can reach a closed session, so the abort only ends the reader, as it does on a
  // transport's one stream. Fails if the abort decides from the stream's own turn
  // (`ownTurnOpen`), which the close leaves open, instead of from the session's fields.
  it("arms no stop gate when the latest send is aborted with its own turn open after a close the client learned of", async () => {
    const chatId = "chat-abort-after-close";
    const appended: string[] = [];
    const server = scriptedServer({
      onAppend: (body) => {
        if (messageIdOf(body) === "u-steer") {
          return Response.json({ code: "session_closed", closedReason: "x" }, { status: 409 });
        }
        appended.push(body.kind);
        return undefined;
      },
    });
    const client = clientFor(chatId, { served: server });
    const abort = new AbortController();
    const connection = server.nextConnection();
    const a = (await client.send(turn(chatId, "a", abort.signal))).getReader();
    await connection;
    server.append(chatId, [turnStartMarker(1, 1), deltaRecord(2, "a1")]);
    expect(await nextDelta(a)).toBe("a1");
    expect(await client.steer(userMessage("steer"))).toBe(false);
    expect(client.state).toMatchObject({ closed: true, isStreaming: false });

    abort.abort();
    await afterQueuedWork();

    expect(await restAfter(a)).toEqual([]);
    expect(client.state.skipToTurnComplete).toBeFalsy();
    expect(appended).toEqual(["message"]);
  });

  // Catches: an earlier stream's events credited to the latest send: its `first-chunk`,
  // `stream-connected` and `turn-completed` carried the newer message's id, and its
  // `turn-completed` the session's cursor instead of its own boundary.
  it("credits each stream's events to its own send and boundary", async () => {
    const server = scriptedServer();
    const events: ChatTransportEvent[] = [];
    const client = clientFor("chat-credit", {
      served: server,
      onEvent: (event) => events.push(event),
    });
    const firstConnection = server.nextConnection();
    const first = await client.send(turn("chat-credit", "one"));
    await firstConnection;
    const second = (await client.send(turn("chat-credit", "two"))).getReader();

    server.append("chat-credit", [turnStartMarker(1, 1), deltaRecord(2, "a"), boundary(3, 1)]);
    await textDeltas(first);

    const own = (type: ChatTransportEvent["type"]) =>
      events.filter((event) => event.type === type) as Array<
        ChatTransportEvent & { messageId?: string; lastEventId?: string }
      >;
    // Both streams read the same records, so both connect, each as its own send.
    expect(own("stream-connected").map((e) => e.messageId)).toEqual(["u-one", "u-two"]);
    expect(own("first-chunk").map((e) => e.messageId)).toEqual(["u-one"]);
    expect(own("turn-completed").map((e) => [e.messageId, e.lastEventId])).toEqual([
      ["u-one", "3"],
    ]);
    await second.cancel();
  });

  // Catches: an earlier stream's `stream-connected` reporting the session's cursor, which
  // the latest stream has moved by the time the earlier one's first record arrives, in
  // place of the position the earlier stream itself began from.
  it("reports the position an earlier stream began from when it connects", async () => {
    const server = scriptedServer();
    const events: ChatTransportEvent[] = [];
    const client = clientFor("chat-connected", {
      served: server,
      onEvent: (event) => events.push(event),
    });
    const firstConnection = server.nextConnection();
    const first = (await client.send(turn("chat-connected", "one"))).getReader();
    const one = await firstConnection;
    const secondConnection = server.nextConnection();
    const second = (await client.send(turn("chat-connected", "two"))).getReader();
    await secondConnection;
    one.lag();
    server.append("chat-connected", [turnStartMarker(1, 2), deltaRecord(2, "a")]);
    expect(await nextDelta(second)).toBe("a");
    expect(client.state.lastEventId).toBe("2");

    one.catchUp();
    await afterQueuedWork();

    const connected = events.filter((event) => event.type === "stream-connected");
    expect(connected.map((e) => e.lastEventId)).toEqual([undefined, undefined]);
    await Promise.all([first.cancel(), second.cancel()]);
  });

  describe("clearStopGate while a stream is gated", () => {
    /** The stopped turn (`.in` seq 1, with the stop at seq 2) died with no boundary; the next send is seq 3. */
    const answerOfSeq3 = [turnStartMarker(1, 3), deltaRecord(2, "x"), boundary(3, 3)];

    // Catches: a clear reaching a stream that captured its gate when it began, as the one
    // `AgentChat` keeps does: only streams that start after the clear are free of the gate.
    it("leaves a stream that is already gated under its gate", async () => {
      const server = scriptedServer();
      const client = clientFor("chat-clear-after", { served: server });
      await client.send(turn("chat-clear-after", "one"));
      await client.stop();
      const connection = server.nextConnection();
      const second = (await client.send(turn("chat-clear-after", "two"))).getReader();
      await connection;

      client.clearStopGate();
      server.append("chat-clear-after", answerOfSeq3);

      await expect(second.read()).rejects.toThrow("output was lost");
    });

    // Catches: a clear that does not free the stream of the next send.
    it("frees a stream that begins after it", async () => {
      const server = scriptedServer();
      const client = clientFor("chat-clear-before", { served: server });
      await client.send(turn("chat-clear-before", "one"));
      await client.stop();
      client.clearStopGate();
      const connection = server.nextConnection();
      const second = await client.send(turn("chat-clear-before", "two"));
      await connection;

      server.append("chat-clear-before", answerOfSeq3);

      expect(await textDeltas(second)).toEqual(["x"]);
    });
  });

  // Catches: a steer's injection applied only by the latest stream: the earlier stream reads
  // the chunk first (the latest is behind) and has to clear the steer. Then, when the latest
  // reads the same chunk, clearing is by id, so the list stays as after one read, with one
  // change published.
  it("clears a steer once when the earlier stream reads its injection chunk before the latest does", async () => {
    const server = scriptedServer();
    const client = clientFor("chat-injected", { served: server });
    const firstConnection = server.nextConnection();
    await client.send(turn("chat-injected", "one"));
    await firstConnection;
    const secondConnection = server.nextConnection();
    await client.send(turn("chat-injected", "two"));
    const two = await secondConnection;
    expect(await client.steer(userMessage("steer"))).toBe(true);
    expect(client.getSnapshot().pendingSteerIds).toEqual(["u-steer"]);
    const pending: Array<readonly string[]> = [];
    client.subscribe(() => pending.push(client.getSnapshot().pendingSteerIds));
    const injection = {
      body: JSON.stringify({
        data: {
          type: "data-pending-message-injected",
          id: "inj",
          data: { messageIds: ["u-steer"] },
        },
        id: "p-1",
      }),
      seq_num: 1,
      timestamp: 1700000000001,
      headers: [] as Array<[string, string]>,
    };

    two.lag();
    server.append("chat-injected", [injection]);
    await afterQueuedWork();
    expect(client.getSnapshot().pendingSteerIds).toEqual([]);
    two.catchUp();
    await afterQueuedWork();

    expect(client.getSnapshot().pendingSteerIds).toEqual([]);
    expect(pending).toEqual([[]]);
  });

  // Catches: the guard for a send aborted during its append looking at the latest stream
  // only. A send that began before it can become the latest after a newer send's stream
  // opened; that newer stream is still open and reading its turn, and the aborted send's
  // stop is chat-wide, so the agent would cancel the turn it reads. No stop is written,
  // and both open streams read their replies whole. Also: the aborted send's message named
  // on the replies' events, or for the chat, once its append landed last.
  it("writes no stop for a send aborted during its append while a newer send's stream is open, though not the latest", async () => {
    const appended: string[] = [];
    const held = new Map([
      ["u-zero", heldRequest()],
      ["u-one", heldRequest()],
    ]);
    const server = scriptedServer({
      onAppend: async (body) => {
        appended.push(body.kind);
        const messageId = (body.payload as { message?: { id?: string } } | undefined)?.message?.id;
        const hold = messageId === undefined ? undefined : held.get(messageId);
        hold?.reach();
        await hold?.released;
        return undefined;
      },
    });
    const chatId = "chat-abort-not-latest";
    const events: ChatTransportEvent[] = [];
    const client = clientFor(chatId, {
      served: server,
      onEvent: (event) => events.push(event),
    });
    const abort = new AbortController();

    const sendingZero = client.send(turn(chatId, "zero"));
    await held.get("u-zero")!.reached;
    const sendingOne = client.send(turn(chatId, "one", abort.signal));
    await held.get("u-one")!.reached;
    const newerConnection = server.nextConnection();
    const newer = await client.send(turn(chatId, "two"));
    await newerConnection;
    // "zero" began before the aborted send and is acknowledged after the newer one's stream
    // opened: it becomes the latest stream, and the newer one stays open.
    const zeroConnection = server.nextConnection();
    held.get("u-zero")!.release();
    const zero = await sendingZero;
    await zeroConnection;
    abort.abort();
    held.get("u-one")!.release();
    const aborted = await sendingOne;
    // `.in` seqs in acknowledgement order: "two" 1, "zero" 2, the aborted "one" 3.
    server.append(chatId, [
      turnStartMarker(1, 1),
      deltaRecord(2, "two"),
      boundary(3, 1),
      turnStartMarker(4, 2),
      deltaRecord(5, "zero"),
      boundary(6, 2),
    ]);

    await afterQueuedWork();
    expect(appended).toEqual(["message", "message", "message"]);
    expect(await textDeltas(newer)).toEqual(["two"]);
    expect(await textDeltas(zero)).toEqual(["zero"]);
    expect(await textDeltas(aborted)).toEqual([]);
    // Each reply names its own send; the chat names the last send credited, "zero".
    expect(namedBy(events, "turn-completed")).toEqual(["u-two", "u-zero"]);
    expect(await namedForAction(client, server, events, { chatId, seq: 7 })).toBe("u-zero");
    expect(appended).toEqual(["message", "message", "message", "message"]);
  });

  // Catches: a send that gives way to a newer send's open stream leaving its own message
  // named for the chat. Its append landed after the newer send's, so the client named it
  // then; the abort came later (from its own `message-sent` handler, or during its
  // turn-start lookup, where the second read of the guard catches it), and the turn running
  // is the newer send's, so that send's message is named again.
  it.each(["message-sent", "lookup"] as const)(
    "names the newer send again when an earlier send aborted on its %s gives way to its stream",
    async (abortOn) => {
      const appended: string[] = [];
      let reachOne!: () => void;
      const oneInFlight = new Promise<void>((resolve) => (reachOne = resolve));
      let releaseOne!: () => void;
      const oneHeld = new Promise<void>((resolve) => (releaseOne = resolve));
      const server = scriptedServer({
        onAppend: async (body) => {
          appended.push(body.kind);
          const messageId = (body.payload as { message?: { id?: string } } | undefined)?.message
            ?.id;
          if (messageId === "u-one") {
            reachOne();
            await oneHeld;
          }
          return undefined;
        },
      });
      let holdLookup = false;
      let reachLookup!: () => void;
      const inLookup = new Promise<void>((resolve) => (reachLookup = resolve));
      let releaseLookup!: () => void;
      const lookupHeld = new Promise<void>((resolve) => (releaseLookup = resolve));
      const chatId = `chat-renamed-${abortOn}`;
      const abort = new AbortController();
      const events: ChatTransportEvent[] = [];
      const client = clientFor(chatId, {
        served: server,
        fetch: async (url, init, ctx) => {
          if (holdLookup && url.includes("/out/records")) {
            holdLookup = false;
            reachLookup();
            await lookupHeld;
          }
          return server.fetch(url, init, ctx);
        },
        onEvent: (event) => {
          events.push(event);
          if (abortOn === "message-sent" && event.type === "message-sent") {
            if (event.messageId === "u-one") abort.abort();
          }
        },
      });

      const sendingOne = client.send(turn(chatId, "one", abort.signal));
      await oneInFlight;
      const newerConnection = server.nextConnection();
      const newer = await client.send(turn(chatId, "two"));
      await newerConnection;
      holdLookup = abortOn === "lookup";
      releaseOne();
      if (abortOn === "lookup") {
        await inLookup;
        abort.abort();
        releaseLookup();
      }

      expect(await textDeltas(await sendingOne)).toEqual([]);
      await afterQueuedWork();
      expect(appended).toEqual(["message", "message"]);
      // Ended first, so only the action's stream reads the record it connects on.
      await newer.cancel();
      expect(await namedForAction(client, server, events, { chatId, seq: 1 })).toBe("u-two");
    }
  );

  // Catches: an earlier send that took the latest place from a newer send's open stream, then
  // gave way during its turn-start lookup (aborted, while that stream is open) or failed there,
  // leaving the chat with no latest stream. The newer stream then read its whole turn without
  // writing the session: the cursor stayed before its turn, the session stayed streaming for
  // the earlier send's input, and a later stop armed a gate for a turn nobody reads.
  it.each(["aborted", "failed"] as const)(
    "hands the session back to the newer send's stream when an earlier send that displaced it %s during its lookup",
    async (endsAs) => {
      const chatId = `chat-handed-back-${endsAs}`;
      const { client, server, newer, endOneInLookup } = await earlierSendDisplacing(chatId);
      await endOneInLookup(endsAs);

      // `.in` seqs in acknowledgement order: "two" 1, "one" 2. The newer turn is the one
      // outstanding again, so a stop now would gate on it.
      expect(client.state.activeInputSeq).toBe(1);
      server.append(chatId, [turnStartMarker(1, 1), deltaRecord(2, "two"), boundary(3, 1)]);
      expect(await textDeltas(newer)).toEqual(["two"]);
      expect(client.state).toMatchObject({ lastEventId: "3", isStreaming: false });
      expect(client.state.activeInputSeq).toBeUndefined();

      await client.stop();
      expect(client.state.skipToTurnComplete).toBeFalsy();
      expect(client.state.supersededInputSeq).toBeUndefined();
    }
  );

  // Catches: the hand-back skipped when the earlier send's own lookup moved its turn's start
  // (the newer turn's reply already on `.out`, its stream not yet reading it), then the send
  // gave way: aborted, or failed by a session subscriber throwing, as the lookup published.
  // The session kept the earlier send's input as outstanding until the newer turn's boundary,
  // so a stop there gated on a turn the newer stream never reads.
  it.each(["aborted", "failed"] as const)(
    "hands the session back to the newer send's stream when an earlier send that displaced it is %s once its lookup moved its turn's start",
    async (endsAs) => {
      const chatId = `chat-handed-back-moved-${endsAs}`;
      const { client, server, newer, abort, sendingOne, landOne } =
        await earlierSendDisplacing(chatId);
      const newerTurnStart = client.state.turnStart;
      const newerConnection = server.connections[0]!;
      newerConnection.lag();
      // `.in` seqs in acknowledgement order: "two" 1, "one" 2. "one"'s turn starts after 3.
      server.append(chatId, [turnStartMarker(1, 1), deltaRecord(2, "two"), boundary(3, 1)]);
      let endOne = true;
      client.subscribe(() => {
        if (!endOne || client.state.turnStart?.lastEventId !== "3") return;
        endOne = false;
        if (endsAs === "aborted") abort.abort();
        else throw new Error("subscriber failed");
      });

      landOne();
      if (endsAs === "aborted") expect(await textDeltas(await sendingOne)).toEqual([]);
      else await expect(sendingOne).rejects.toThrow("subscriber failed");

      expect(client.state.activeInputSeq).toBe(1);
      expect(client.state.turnStart).toBe(newerTurnStart);
      newerConnection.catchUp();
      expect(await textDeltas(newer)).toEqual(["two"]);
      expect(client.state).toMatchObject({ lastEventId: "3", isStreaming: false });
    }
  );

  // Catches: the hand-back writing the newer turn's fields back over a close the client
  // learned of after the earlier send wrote its own (a steer refused 409 `session_closed`
  // during its lookup): the session stayed streaming for the newer turn, and the newer
  // stream's own `session-closed` record changes nothing on a session already closed. Also:
  // a close learned before the earlier send landed leaving the session streaming for that
  // send, when the hand-back skips a closed session whose fields still hold its write.
  it.each([
    ["aborted", "during its lookup"],
    ["aborted", "before its append landed"],
    ["failed", "before its append landed"],
  ] as const)(
    "leaves the session closed and not streaming when an earlier send that displaced the newer one is %s after a close learned %s",
    async (endsAs, closeLearned) => {
      const chatId = `chat-handed-back-closed-${endsAs}-${closeLearned.split(" ")[0]}`;
      const { client, server, newer, endOneInLookup } = await earlierSendDisplacing(
        chatId,
        (messageId) =>
          messageId === "u-steer"
            ? Response.json({ code: "session_closed", closedReason: "x" }, { status: 409 })
            : undefined
      );
      const published: Array<ReturnType<typeof client.getSnapshot>["persisted"]> = [];
      client.subscribe(() => published.push(client.getSnapshot().persisted));
      const refusedSteer = async () => {
        expect(await client.steer(userMessage("steer"))).toBe(false);
        expect(client.state.closed).toBe(true);
      };

      if (closeLearned === "during its lookup") {
        await endOneInLookup(endsAs, refusedSteer);
      } else {
        await refusedSteer();
        await endOneInLookup(endsAs);
      }
      server.append(chatId, [sessionClosedRecord(1)]);
      expect(await textDeltas(newer)).toEqual([]);

      const closed = { closed: true, isStreaming: false, activeInputSeq: undefined };
      expect(client.state).toMatchObject(closed);
      expect(published.at(-1)).toMatchObject(closed);
    }
  );

  // Catches: the hand-back restoring the turn fields the send it withdrew had displaced, not
  // those of the stream that is the latest again. Sends "a", "c", "b" in that order; `.in`
  // acknowledges "b" 1, "a" 2, "c" 3, so "a" displaces "b" and "c" displaces "a". When "a"
  // withdraws first, "c" hands back to "b" with "a"'s fields: the session says "a"'s input
  // is outstanding, and a stop gates on it. Either order must leave "b"'s fields.
  it.each(["a", "c"] as const)(
    "hands the reading stream back its own turn when two sends that displaced it in turn withdraw, %s first",
    async (first) => {
      const { client, b, aborts, sends, turnStarts } = await sendsDisplacingInTurn(
        `chat-handed-back-chain-${first}`
      );
      expect(client.state.activeInputSeq).toBe(3);

      aborts.a.abort();
      aborts.c.abort();
      for (const send of first === "a" ? [sends.a, sends.c] : [sends.c, sends.a]) {
        send.lookup.release();
        expect(await textDeltas(await send.sending)).toEqual([]);
      }

      expect(client.state.activeInputSeq).toBe(1);
      expect(client.state.turnStart).toBe(turnStarts.b);
      await client.stop();
      expect(client.state).toMatchObject({ skipToTurnComplete: true, supersededInputSeq: 1 });
      await textDeltas(b);
    }
  );

  // Catches: an earlier send's turn-start lookup writing the session's cursor and resume point
  // while a newer send's stream is the latest. "a"'s lookup places its turn (after "b"'s
  // boundary) while "c" holds the session; "c", withdrawing, no longer found its own write
  // there and handed nothing back, so the session said "c"'s input (3) was outstanding while
  // "a", the latest again, read its own turn.
  it("hands the reading stream back its own turn when its lookup placed the turn while a newer send held the session", async () => {
    const chatId = "chat-handed-back-after-earlier-lookup";
    const { client, server, b, bOut, aborts, sends, turnStarts } =
      await sendsDisplacingInTurn(chatId);
    // "b" reads none of what follows, so its turn and stream stay open.
    bOut.lag();
    server.append(chatId, [deltaRecord(1, "b"), boundary(2, 1)]);
    sends.a.lookup.release();
    const a = await sends.a.sending;

    aborts.c.abort();
    sends.c.lookup.release();
    expect(await textDeltas(await sends.c.sending)).toEqual([]);

    expect(client.state.activeInputSeq).toBe(2);
    expect(client.state.turnStart).toBe(turnStarts.a);
    server.append(chatId, [deltaRecord(3, "a"), boundary(4, 2)]);
    expect(await textDeltas(a)).toEqual(["a"]);
    expect(client.state).toMatchObject({ isStreaming: false, lastEventId: "4" });
    await b.cancel();
  });

  // Catches: an earlier send's turn-start lookup moving the session's cursor back behind the
  // latest stream, which had read further (a reload would replay what it read), and moving
  // that stream's resume point. "a" is acknowledged 2 and "c" 3, after a turn that answered
  // 1; "a"'s lookup is held while "c"'s stream reads "a"'s reply and the start of its own
  // (marked, so it is delivered as it comes).
  it("keeps an earlier send's lookup from moving the cursor back behind the latest stream", async () => {
    const chatId = "chat-lookup-behind-latest";
    const aLookup = heldRequest();
    const server = scriptedServer({
      firstSeq: 2,
      onRecordsRead: (call) => {
        if (call !== 1) return undefined;
        aLookup.reach();
        return aLookup.released;
      },
    });
    server.append(chatId, [deltaRecord(1, "earlier"), boundary(2, 1)]);
    const client = clientFor(chatId, { served: server });
    const sendingA = client.send(turn(chatId, "a"));
    await aLookup.reached;
    const c = (await client.send(turn(chatId, "c"))).getReader();
    server.append(chatId, [
      deltaRecord(3, "a"),
      boundary(4, 2),
      turnStartMarker(5, 3),
      deltaRecord(6, "c"),
    ]);
    expect(await nextDelta(c)).toBe("c");
    const latest = { lastEventId: client.state.lastEventId, turnStart: client.state.turnStart };
    expect(latest.lastEventId).toBe("6");

    aLookup.release();
    const a = await sendingA;
    expect(client.state.lastEventId).toBe(latest.lastEventId);
    expect(client.state.turnStart).toBe(latest.turnStart);

    server.append(chatId, [boundary(7, 3)]);
    expect(await restAfter(c)).toEqual([]);
    expect(await textDeltas(a)).toEqual(["a"]);
  });

  // Catches: an earlier send whose lookup finds no cursor starting its stream from the
  // session's cursor, which the newer send's stream moved past the earlier reply while the
  // lookup was held: the earlier send returned the newer send's reply as its own. "a" has no
  // cursor; "b"'s stream reads through "a"'s reply and boundary (4) into its own turn.
  it("reads an earlier send's own reply when a newer stream read past it during the earlier send's lookup", async () => {
    const chatId = "chat-lookup-overtaken-by-newer-reads";
    const aLookup = heldRequest();
    const server = scriptedServer({
      onRecordsRead: (call) => {
        if (call !== 1) return undefined;
        aLookup.reach();
        return aLookup.released;
      },
    });
    const client = clientFor(chatId, { served: server });
    const sendingA = client.send(turn(chatId, "a"));
    await aLookup.reached;
    const bConnection = server.nextConnection();
    const b = (await client.send(turn(chatId, "b"))).getReader();
    await bConnection;
    server.append(chatId, [
      turnStartMarker(1, 1),
      deltaRecord(2, "a1"),
      deltaRecord(3, "a2"),
      boundary(4, 1),
      turnStartMarker(5, 2),
      deltaRecord(6, "b1"),
    ]);
    expect(await nextDelta(b)).toBe("b1");
    expect(client.state.lastEventId).toBe("6");

    aLookup.release();
    const a = await sendingA;
    server.append(chatId, [deltaRecord(7, "b2"), boundary(8, 2)]);

    const [aReply, bRest] = await Promise.all([textDeltas(a), restAfter(b)]);
    expect(aReply).toEqual(["a1", "a2"]);
    expect(bRest).toEqual(["b2"]);
  });

  // Catches: the same, against the real agent. The session exists before this client joins
  // it, so its first send looks up where its turn starts; the app's `fetch` holds that lookup
  // while "two"'s stream reads all of "one"'s reply and the start of its own.
  it("reads an earlier send's own reply from the real agent when a newer stream read past it during the lookup", async () => {
    const { agent, gate } = threePartAgent("srv-lookup-overtaken");
    const openOne = gate("one");
    const openTwo = gate("two");
    const { chatId } = serve(agent);
    await clientFor(chatId).start();
    const oneLookup = heldRequest();
    let lookups = 0;
    const client = createChatSessionClient({
      chatId,
      task: "test-agent",
      accessToken: "tr_a",
      baseURL: "https://a.test",
      fetch: async (url, init) => {
        if (url.includes("/out/records") && ++lookups === 1) {
          oneLookup.reach();
          await oneLookup.released;
        }
        return globalThis.fetch(url, init);
      },
    });
    await client.start();

    const sendingOne = client.send(turn(chatId, "one"));
    await oneLookup.reached;
    const two = (await client.send(turn(chatId, "two"))).getReader();
    openOne();
    expect(await nextDelta(two)).toBe("a:two");

    oneLookup.release();
    const one = await sendingOne;
    openTwo();
    const [oneReply, twoRest] = await Promise.all([textDeltas(one), restAfter(two)]);
    expect(oneReply).toEqual(["a:one", "b:one", "c:one"]);
    expect(twoRest).toEqual(["b:two", "c:two"]);
  });

  // Catches: the stop an earlier send's abort writes reaching the newer send's turn on the
  // real agent, which applies a stop to whichever turn runs: "two"'s reply ended after its
  // first part and read as complete. "one"'s `.out` connection is held by the app's `fetch`,
  // so its reader has read nothing, its own boundary included, when its caller aborts.
  it("leaves the newer turn running on the real agent when an earlier send that has not read its boundary is aborted", async () => {
    const { agent, gate } = threePartAgent("srv-abort-earlier");
    const openTwo = gate("two");
    const { chatId, harness, state } = serve(agent);
    const oneOut = heldRequest();
    let outs = 0;
    const client = createChatSessionClient({
      chatId,
      task: "test-agent",
      accessToken: "tr_a",
      baseURL: "https://a.test",
      fetch: async (url, init) => {
        if (/\/out(\?|$)/.test(url) && ++outs === 1) {
          oneOut.reach();
          await new Promise<void>((resolve, reject) => {
            void oneOut.released.then(resolve);
            init?.signal?.addEventListener(
              "abort",
              () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
              { once: true }
            );
          });
        }
        return globalThis.fetch(url, init);
      },
    });
    await client.start();
    const isOneBoundary = (record: (typeof harness.outRecords)[number]) =>
      record.headers.some(
        ([key, value]) => key === "trigger-control" && value === "turn-complete"
      ) && record.headers.some(([key, value]) => key === "session-in-event-id" && value === "1");

    const abort = new AbortController();
    const one = await client.send(turn(chatId, "one", abort.signal));
    await oneOut.reached;
    await vi.waitFor(() => expect(harness.outRecords.some(isOneBoundary)).toBe(true));
    const two = (await client.send(turn(chatId, "two"))).getReader();
    expect(await nextDelta(two)).toBe("a:two");

    abort.abort();
    expect(await textDeltas(one)).toEqual([]);
    await afterQueuedWork();
    expect(state.appends.map((append) => append.payload.message?.id ?? "stop")).toEqual([
      "u-one",
      "u-two",
    ]);
    openTwo();
    expect(await restAfter(two)).toEqual(["b:two", "c:two"]);
  });

  // Catches: an earlier send's stream taking the stop gate a newer send's abort armed while
  // the earlier send's lookup was held: it skipped its own whole reply and boundary as the
  // stopped turn's, then failed at the newer turn's boundary with its output lost. And its
  // lookup taking that stop as its own: it gave up the turn it found and held from the log's
  // start, where a turn no marker or boundary cursor places (1-2) came ahead of its own, and
  // returned that turn's text. "a" is `.in` seq 1, "b" seq 2; "b"'s caller aborts before its
  // reader reads anything.
  it("leaves an earlier send's reply alone when a newer send is aborted during the earlier send's lookup", async () => {
    const chatId = "chat-lookup-newer-aborted";
    const aLookup = heldRequest();
    const server = scriptedServer({
      onRecordsRead: (call) => {
        if (call !== 1) return undefined;
        aLookup.reach();
        return aLookup.released;
      },
    });
    server.append(chatId, [deltaRecord(1, "earlier"), cursorlessBoundary(2)]);
    const client = clientFor(chatId, { served: server });
    const sendingA = client.send(turn(chatId, "a"));
    await aLookup.reached;
    const bAbort = new AbortController();
    const bConnection = server.nextConnection();
    const b = await client.send(turn(chatId, "b", bAbort.signal));
    await bConnection;
    bAbort.abort();
    expect(await textDeltas(b)).toEqual([]);
    await afterQueuedWork();
    expect(client.state).toMatchObject({ skipToTurnComplete: true, supersededInputSeq: 2 });
    server.append(chatId, [
      turnStartMarker(3, 1),
      deltaRecord(4, "a1"),
      boundary(5, 1),
      turnStartMarker(6, 2),
      boundary(7, 2),
    ]);

    aLookup.release();
    expect(await textDeltas(await sendingA)).toEqual(["a1"]);
  });

  // Catches: a send's lookup reading the live cursor where its stream reads the one it
  // registered with. A session subscriber seeds a cursor (2) in the commit the send makes as
  // it registers, after its snapshot was taken: the live cursor skipped the lookup, and the
  // stream started from the snapshot's unset cursor, returning the earlier turn's text (1-2),
  // which no marker or boundary cursor places, as its own. "a" is `.in` seq 1.
  it("reads its own reply when a session subscriber seeds a cursor as the send registers", async () => {
    const chatId = "chat-cursor-seeded-in-registration";
    const server = scriptedServer();
    server.append(chatId, [
      deltaRecord(1, "earlier"),
      cursorlessBoundary(2),
      turnStartMarker(3, 1),
      deltaRecord(4, "a1"),
      boundary(5, 1),
    ]);
    const client = clientFor(chatId, { served: server });
    let seeded = false;
    client.subscribe(() => {
      if (seeded || !client.state.isStreaming) return;
      seeded = true;
      client.seedCursor("2");
    });

    expect(await textDeltas(await client.send(turn(chatId, "a")))).toEqual(["a1"]);
    expect(seeded).toBe(true);
  });

  // Catches: the hand-back writing back an abandoned turn as outstanding. `clearStopGate`
  // during the earlier send's lookup declares the outstanding turn dead; restoring the newer
  // turn's flag over it would let a later stop gate on a turn that will never end.
  it("keeps the turn abandoned when clearStopGate runs while an earlier send that displaced the newer one looks up its turn", async () => {
    const { client, newer, endOneInLookup } = await earlierSendDisplacing(
      "chat-handed-back-abandoned"
    );

    await endOneInLookup("aborted", () => client.clearStopGate());

    expect(client.state.outstandingTurnAbandoned).toBe(true);
    await newer.cancel();
  });

  // Catches: a session subscriber that throws when an earlier send writes its turn (a newer
  // send's stream open) skipping the send's end, so the listener the client put on the
  // caller's signal stayed there; the send still rejects with the subscriber's error.
  it("rejects with a throwing subscriber's error and leaves no listener on the caller's signal", async () => {
    const { client, newer, abort, sendingOne, landOne } = await earlierSendDisplacing(
      "chat-handed-back-subscriber-throws"
    );
    let throwing = false;
    client.subscribe(() => {
      if (client.getSnapshot().persisted.activeInputSeq === 2) throwing = true;
      if (throwing) throw new Error("subscriber failed");
    });

    landOne();
    await expect(sendingOne).rejects.toThrow("subscriber failed");
    throwing = false;

    expect(getEventListeners(abort.signal, "abort")).toHaveLength(0);
    await newer.cancel();
  });

  // Catches: a send that fails after it registered its stream (here, the app's `baseURL`
  // throwing for the turn-start lookup) leaving that stream in the open set, where nothing
  // frees it before a stop or a close: one per failed send, on a client that lives on.
  it("leaves no stream behind when a send fails before its stream opens", async () => {
    const server = scriptedServer();
    const client = clientFor("chat-lookup-fails", {
      served: server,
      baseURL: (ctx) => {
        if (ctx.endpoint === "out") throw new Error("no .out for you");
        return "https://a.test";
      },
    });
    const { streams } = (client as unknown as { host: { streams: ParallelStreams } }).host;

    await expect(client.send(turn("chat-lookup-fails", "one"))).rejects.toThrow("no .out for you");

    expect(streams.has("chat-lookup-fails")).toBe(false);
  });

  // Catches: a stop or a close leaving an earlier stream reading, which would hold its
  // connection open and write the session after the client was told to end.
  it.each([
    ["stop", (client: ReturnType<typeof clientFor>) => client.stop()],
    ["close", (client: ReturnType<typeof clientFor>) => client.close()],
  ])("aborts every open stream on %s", async (_name, end) => {
    const server = scriptedServer();
    const client = clientFor("chat-end", { served: server });
    const firstConnection = server.nextConnection();
    const first = await client.send(turn("chat-end", "one"));
    const one = await firstConnection;
    server.append("chat-end", [deltaRecord(1, "a")]);
    const secondConnection = server.nextConnection();
    const second = await client.send(turn("chat-end", "two"));
    const two = await secondConnection;
    server.append("chat-end", [deltaRecord(2, "a")]);
    expect(one.signal?.aborted).toBe(false);
    expect(two.signal?.aborted).toBe(false);

    await end(client);

    expect(one.signal?.aborted).toBe(true);
    expect(two.signal?.aborted).toBe(true);
    await Promise.all([textDeltas(first), textDeltas(second)]);
  });

  // Catches: a stream's own end leaving it in the slots, to be aborted again after it
  // is gone, or to be treated as live by a later send.
  it("leaves no open connection once every turn has ended", async () => {
    const { agent } = threePartAgent("srv-ended");
    const { chatId, state } = serve(agent);
    const client = clientFor(chatId);

    await textDeltas(await client.send(turn(chatId, "one")));
    await textDeltas(await client.send(turn(chatId, "two")));

    expect(state.openOuts).toBe(0);
  });
});

describe("ParallelStreams", () => {
  // Catches: a slot that lets an earlier stream own the session, or keeps an ended one
  // to be aborted again; and a tab claim freed by a stream that was not the latest.
  it("has one owner per chat, forgets a stream that ended, and frees the claim for the latest only", () => {
    const released: string[] = [];
    const streams = new ParallelStreams({ release: (chatId) => released.push(chatId) });
    const earlier = streams.supersede("chat", streams.startSend());
    const latest = streams.supersede("chat", streams.startSend());

    expect([streams.owns("chat", earlier), streams.owns("chat", latest)]).toEqual([false, true]);
    expect(earlier.signal.aborted).toBe(false);

    streams.releaseIfOwner("chat", earlier);
    expect(released).toEqual([]);
    streams.abortAndForget("chat");

    expect(earlier.signal.aborted).toBe(false);
    expect(latest.signal.aborted).toBe(true);
    expect(streams.owns("chat", latest)).toBe(false);

    const next = streams.supersede("chat", streams.startSend());
    streams.releaseIfOwner("chat", next);
    expect(released).toEqual(["chat"]);
  });

  // Catches: a send that withdraws handing the latest place to nothing instead of the stream
  // it displaced that is still reading, also when a send between them withdrew first; and
  // handing it to a displaced stream that has ended. Also: the turn handed back being the one
  // the withdrawn send displaced, when a send between them withdrew first, instead of the
  // turn of the stream that reads again (the between send's snapshot moves with its place).
  it("hands the latest place back, with its own turn, to the displaced stream still reading when a send withdraws", () => {
    const released: string[] = [];
    const streams = new ParallelStreams({ release: (chatId) => released.push(chatId) });
    const turnOf = (activeInputSeq: number) => ({
      activeInputSeq,
      isStreaming: true,
      turnStart: { lastEventId: undefined },
      outstandingTurnAbandoned: false,
    });
    const reading = streams.supersede("chat", streams.startSend());
    const between = streams.supersede("chat", streams.startSend(), turnOf(1));
    const latest = streams.supersede("chat", streams.startSend(), turnOf(2));

    expect(streams.withdraw("chat", between)).toBeUndefined();
    expect(streams.owns("chat", latest)).toBe(true);
    expect(streams.withdraw("chat", latest)).toEqual(turnOf(1));
    expect(streams.owns("chat", reading)).toBe(true);
    expect(released).toEqual([]);

    const next = streams.supersede("chat", streams.startSend(), turnOf(3));
    streams.releaseIfOwner("chat", reading);
    expect(streams.withdraw("chat", next)).toBeUndefined();
    expect(streams.owns("chat", next)).toBe(false);
    expect(released).toEqual(["chat"]);
    expect(streams.has("chat")).toBe(false);
  });

  // Catches: `abortAll` missing a chat, or an earlier stream.
  it("aborts every stream of every chat", () => {
    const streams = new ParallelStreams({ release: () => {} });
    const open = ["a", "a", "b"].map((chatId) => streams.supersede(chatId, streams.startSend()));

    streams.abortAll();

    expect(open.map((c) => c.signal.aborted)).toEqual([true, true, true]);
  });
});
