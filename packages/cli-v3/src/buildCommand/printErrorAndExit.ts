/**
 * Prints `text` to stderr, then exits with code 1 once it has been written. On a pipe (a docker
 * build step's output) stderr is asynchronous, and an immediate `process.exit` drops what the pipe
 * hasn't taken yet. Exiting rather than ending the process naturally: whatever started (the
 * indexer's worker, say) can keep it alive.
 */
export function printErrorAndExit(text: string): void {
  process.stderr.write(`${text}\n`, () => process.exit(1));
}
