export function safeUrlHost(url: string, base?: string): string {
  try {
    return new URL(url, base).host || "unknown";
  } catch {
    return "unknown";
  }
}
