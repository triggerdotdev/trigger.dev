import { getSchemaParseFn, parsePacket } from "@trigger.dev/core/v3";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod/v4";
import { bufferItems_internal } from "../src/v3/shared.js";

type BufferBody = { items: { payload: unknown; options: Record<string, unknown> }[] };

describe("buffered trigger requests", () => {
  let server: Server;
  let baseURL: string;
  let bodies: BufferBody[];

  beforeAll(async () => {
    server = createServer((req, res) => {
      let data = "";
      req.on("data", (chunk) => (data += chunk));
      req.on("end", () => {
        bodies.push(JSON.parse(data));
        res.writeHead(202).end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  beforeEach(() => {
    bodies = [];
  });

  const clientConfig = () => ({ clientConfig: { baseURL, accessToken: "tr_dev_test" } });

  // What the worker gets for a sent item: the server stores an application/json payload as
  // JSON.stringify(payload) (toRawPacket), then the worker parses the packet.
  const asWorker = (item: BufferBody["items"][number]) =>
    parsePacket({
      data: JSON.stringify(item.payload),
      dataType: item.options.payloadType as string,
    });

  // Catches: the SDK keeping only the options it knows, so a JavaScript caller's `delay` or
  // `queue` was dropped silently instead of refused by the server with a 400.
  it("sends options it doesn't know so the server can refuse them", async () => {
    await bufferItems_internal(
      "t",
      [{ payload: { a: 1 }, options: { bufferKey: "k", delay: "1h" } as never }],
      undefined,
      "trigger()",
      clientConfig()
    );

    const options = bodies[0]!.items[0]!.options;
    expect(options).toMatchObject({ bufferKey: "k", delay: "1h" });
    expect(typeof options.requestId).toBe("string");
  });

  // Catches: the SDK sending the schema's output, which the worker then parses with the schema
  // again (a string-to-number transform failed the whole window).
  it("validates with the schema but sends the input", async () => {
    const parse = getSchemaParseFn(z.string().transform(Number));

    await bufferItems_internal("t", [{ payload: "42" }], parse, "trigger()", clientConfig());

    expect(bodies[0]!.items[0]!.payload).toBe("42");
    await expect(
      bufferItems_internal("t", [{ payload: 42 }], parse, "trigger()", clientConfig())
    ).rejects.toThrow();
    expect(bodies).toHaveLength(1);
  });

  // Catches: an input that loses its fields in serialization passing the schema in the SDK, then
  // failing the whole window when the worker parses what was actually sent.
  it("validates the value the worker will decode", async () => {
    const parse = getSchemaParseFn(
      z.preprocess(
        (input) => (input instanceof FormData ? Object.fromEntries(input) : input),
        z.object({ id: z.string() })
      )
    );
    const form = new FormData();
    form.set("id", "item_1");

    await expect(
      bufferItems_internal("t", [{ payload: form }], parse, "trigger()", clientConfig())
    ).rejects.toThrow();
    await bufferItems_internal(
      "t",
      [{ payload: "" }],
      getSchemaParseFn(z.string()),
      "trigger()",
      clientConfig()
    );
    expect(bodies).toHaveLength(1);
  });

  // Catches: an undefined input sent without packet data, so the request lost its `payload` and
  // the server refused it before a schema default could apply.
  it("sends an undefined item so the worker's schema default applies", async () => {
    const parse = getSchemaParseFn(z.string().default("fallback"));

    await bufferItems_internal("t", [{ payload: undefined }], parse, "trigger()", clientConfig());

    const item = bodies[0]!.items[0]!;
    expect(typeof item.payload).toBe("string");
    const decoded = await parsePacket({
      data: item.payload as string,
      dataType: item.options.payloadType as string,
    });
    expect(decoded).toBeUndefined();
    expect(await parse(decoded)).toBe("fallback");
  });

  // Catches: an object SuperJSON can't encode (an own `prototype` field) failing local validation,
  // although the server stores it as JSON and the worker parses it fine.
  it("validates an item that falls back to plain JSON", async () => {
    const parse = getSchemaParseFn(z.object({ prototype: z.string() }));

    await bufferItems_internal(
      "t",
      [{ payload: { prototype: "draft" } }],
      parse,
      "trigger()",
      clientConfig()
    );

    expect(bodies[0]!.items[0]!.payload).toEqual({ prototype: "draft" });
  });

  // Catches: a schema that mutates its input changing the plain JSON value the SDK sends, so the
  // worker applied the transform a second time.
  it("sends the input unchanged when the schema mutates it", async () => {
    const parse = async (input: unknown) => {
      (input as { amount: number }).amount *= 100;
      return input;
    };

    await bufferItems_internal(
      "t",
      [{ payload: { prototype: "draft", amount: 3 } }],
      parse,
      "trigger()",
      clientConfig()
    );

    expect(bodies[0]!.items[0]!.payload).toEqual({ prototype: "draft", amount: 3 });
    expect(await asWorker(bodies[0]!.items[0]!)).toEqual({ prototype: "draft", amount: 3 });
  });

  // Catches: a plain JSON fallback that serializes to a string being parsed as raw JSON in the SDK
  // (and refused), although the worker receives the string.
  it("validates a plain JSON fallback that serializes to a string", async () => {
    const item = { prototype: "draft", toJSON: () => "draft" };

    await bufferItems_internal(
      "t",
      [{ payload: item }],
      getSchemaParseFn(z.literal("draft")),
      "trigger()",
      clientConfig()
    );

    expect(bodies[0]!.items[0]!.payload).toBe("draft");
    expect(await asWorker(bodies[0]!.items[0]!)).toBe("draft");
  });

  // Catches: a key-aware toJSON validated at the root but sent nested as `payload`, so the worker
  // saw a different value than the SDK checked and failed the window.
  it("validates and sends the same value for a plain JSON fallback", async () => {
    const parse = getSchemaParseFn(z.object({ prototype: z.string() }));
    const item = {
      prototype: "draft",
      toJSON(key: string) {
        return { prototype: key === "" ? "draft" : null };
      },
    };

    await expect(
      bufferItems_internal("t", [{ payload: item }], parse, "trigger()", clientConfig())
    ).rejects.toThrow();
    expect(bodies).toHaveLength(0);
  });
});
