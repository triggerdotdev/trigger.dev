export type BuildEnvVarReport = {
  synced: Set<string>;
  syncedParent: Set<string>;
};

export function createBuildEnvVarReport(): BuildEnvVarReport {
  return { synced: new Set(), syncedParent: new Set() };
}
