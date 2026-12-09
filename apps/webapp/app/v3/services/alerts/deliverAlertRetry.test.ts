import { describe, expect, it } from "vitest";
import { DELIVER_ALERT_MAX_ATTEMPTS, isLastDeliverAlertAttempt } from "./deliverAlertRetry";

describe("isLastDeliverAlertAttempt", () => {
  it.each([
    [0, false],
    [1, false],
    [DELIVER_ALERT_MAX_ATTEMPTS - 1, true],
  ])("attempt %i -> %s", (attempt, expected) => {
    expect(isLastDeliverAlertAttempt(attempt)).toBe(expected);
  });
});
