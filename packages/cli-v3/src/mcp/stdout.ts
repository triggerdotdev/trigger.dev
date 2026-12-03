import type { Writable } from "node:stream";

/**
 * Keeps stdout for MCP messages only. Returns the stream the transport writes to; every other
 * write to `stdout` (console.log in a user's config, prompts) goes to `stderr` instead.
 */
export function claimStdout(
  stdout: NodeJS.WriteStream = process.stdout,
  stderr: NodeJS.WritableStream = process.stderr
) {
  const writeMessage = stdout.write.bind(stdout);
  const writeElsewhere = stderr.write.bind(stderr) as (...args: unknown[]) => boolean;
  stdout.write = ((...args: unknown[]) => writeElsewhere(...args)) as typeof stdout.write;

  // The SDK's stdio transport only calls write() and once("drain").
  const transportStdout = {
    write: (chunk: string) => writeMessage(chunk),
    once: (event: string, listener: () => void) => {
      stdout.once(event, listener);
      return transportStdout;
    },
  };
  return transportStdout as unknown as Writable;
}
