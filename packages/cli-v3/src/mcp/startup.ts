// Telemetry must see the project's profile, so it is adopted before the session starts.
export async function handleInitialized(deps: {
  log: () => void;
  loadProjectProfile: () => Promise<void>;
  sessionStarted: () => void;
}) {
  deps.log();
  await deps.loadProjectProfile().catch(() => {});
  deps.sessionStarted();
}

export function adoptProjectProfile(
  options: { profile?: string; profileFromFlag?: boolean },
  configProfile: string | undefined,
  onChanged: () => void
) {
  if (options.profileFromFlag) return false;
  if (!configProfile || configProfile === options.profile) return false;
  options.profile = configProfile;
  onChanged();
  return true;
}
