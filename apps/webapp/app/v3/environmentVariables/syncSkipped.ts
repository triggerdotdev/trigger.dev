/** A parent skip doesn't count when the same sync wrote that name to the branch for builds: the branch value wins. */
export function syncSkippedNames(sync: {
  skipped: Iterable<string>;
  parentSkipped: Iterable<string>;
  writtenForBuilds: Iterable<string>;
}): string[] {
  const written = new Set(sync.writtenForBuilds);
  return [
    ...new Set([...sync.skipped, ...[...sync.parentSkipped].filter((key) => !written.has(key))]),
  ].sort();
}
