import { describe, expect, it } from "vitest";
import { oneAtATime } from "./oneAtATime.js";

describe("oneAtATime", () => {
  it("sends one heartbeat for a burst of heartbeat messages, then the next one after it", async () => {
    const answers: Array<() => void> = [];
    let requests = 0;
    const heartbeat = oneAtATime(async () => {
      requests++;
      await new Promise<void>((resolve) => answers.push(resolve));
    });

    // The task process asks 50 times before the platform has answered the first.
    const burst = Array.from({ length: 50 }, () => heartbeat());
    // Catches: every heartbeat message of a burst becoming a request to the platform.
    expect(requests).toBe(1);

    answers.shift()?.();
    const sent = await Promise.all(burst);
    expect(sent.filter(Boolean)).toHaveLength(1);

    const next = heartbeat();
    expect(requests).toBe(2);
    answers.shift()?.();
    await expect(next).resolves.toBe(true);
  });

  it("sends again after a heartbeat that failed", async () => {
    let requests = 0;
    const heartbeat = oneAtATime(async () => {
      if (++requests === 1) throw new Error("connection refused");
    });

    await expect(heartbeat()).rejects.toThrow("connection refused");
    // Catches: one failed heartbeat stopping every later one of the run.
    await expect(heartbeat()).resolves.toBe(true);
    expect(requests).toBe(2);
  });
});
