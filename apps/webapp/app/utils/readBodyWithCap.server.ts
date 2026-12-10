const DISCARD_TIMEOUT_MS = 30_000;

// Reads a body without buffering more than `limitBytes`. Returns null when the body is over it.
export async function readBodyWithCap(
  request: Request,
  limitBytes: number,
  options: { discardExcessUpTo?: number } = {}
): Promise<Uint8Array | null> {
  if (!request.body) {
    return new Uint8Array(0);
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let exceeded = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > limitBytes) {
        exceeded = true;
        break;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (exceeded) {
    if (options.discardExcessUpTo === undefined) await request.body.cancel();
    else discardBody(request, options.discardExcessUpTo - total);
    return null;
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

// Cancelling a Node request's body destroys its socket before any response is sent.
export function discardBody(request: Request, maxBytes: number): void {
  let discarded = 0;
  const sink = new WritableStream<Uint8Array>({
    write(chunk) {
      discarded += chunk.byteLength;
      if (discarded > maxBytes) throw new Error("Request body is over the discard limit");
    },
  });
  request.body?.pipeTo(sink, { signal: AbortSignal.timeout(DISCARD_TIMEOUT_MS) }).catch(() => {});
}
