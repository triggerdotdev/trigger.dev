import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { claimStdout } from "./stdout.js";

function sink() {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  });
  return { stream, chunks };
}

describe("claimStdout", () => {
  it("keeps MCP messages on stdout and sends other output to stderr", async () => {
    const stdout = sink();
    const stderr = sink();
    const transport = new StdioServerTransport(
      new PassThrough(),
      claimStdout(stdout.stream as unknown as NodeJS.WriteStream, stderr.stream)
    );

    stdout.stream.write("printed by a config\n");
    await transport.send({ jsonrpc: "2.0", method: "notifications/initialized" });

    expect(stdout.chunks).toEqual(['{"jsonrpc":"2.0","method":"notifications/initialized"}\n']);
    expect(stderr.chunks).toEqual(["printed by a config\n"]);
  });

  it("passes backpressure from the real stdout to the transport", () => {
    const realStdout = Object.assign(new EventEmitter(), { write: () => false });
    const transportStdout = claimStdout(realStdout as unknown as NodeJS.WriteStream, sink().stream);
    let drained = false;

    expect(transportStdout.write("message\n")).toBe(false);
    transportStdout.once("drain", () => (drained = true));
    realStdout.emit("drain");

    expect(drained).toBe(true);
  });
});
