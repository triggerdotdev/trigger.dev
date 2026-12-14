import { useCallback, useState } from "react";

export function useCopy(value: string, duration = 1500) {
  const [copied, setCopied] = useState(false);

  /** Resolves true once the value is on the clipboard; false when the write fails. */
  const copy = useCallback(
    async (e?: React.MouseEvent) => {
      if (e) {
        e.preventDefault();
        e.stopPropagation();
      }
      try {
        // Throws when the clipboard API is unavailable and rejects when the write is denied.
        await navigator.clipboard.writeText(value);
      } catch {
        return false;
      }
      setCopied(true);
      setTimeout(() => {
        setCopied(false);
      }, duration);
      return true;
    },
    [value, duration]
  );

  return { copy, copied };
}
