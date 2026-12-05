import { json } from "@remix-run/server-runtime";
import type { IOPacket } from "@trigger.dev/core/v3";

/**
 * The packet for data that holds only JSON values, such as a parsed JSON request body. It is
 * stored as plain JSON, which `parsePacket` reads back to the same value.
 */
export function jsonPacket(data: unknown): IOPacket {
  if (data === undefined) return { dataType: "application/json" };
  if (typeof data === "string") return { data, dataType: "text/plain" };
  try {
    return { data: JSON.stringify(data), dataType: "application/json" };
  } catch {
    // JSON.stringify only throws here when the value is nested past the stack limit.
    throw new Error("Data is nested too deeply to store");
  }
}

/** `jsonPacket` for a route: data nested too deeply is a 400. */
export function jsonBodyPacket(data: unknown): IOPacket {
  try {
    return jsonPacket(data);
  } catch {
    throw json({ error: "Request body is nested too deeply" }, { status: 400 });
  }
}
