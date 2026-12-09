import { describe, expect, it } from "vitest";
import { formatLimits } from "~/mcp/tools/format/queues";
import {
  dayQuotas,
  type LimitsResult,
  type QuotaInfo,
} from "~/presenters/v3/LimitsPresenter.server";

const webhookRetention = (limit: number): QuotaInfo => ({
  name: "Webhook delivery retention",
  description: "",
  limit,
  currentUsage: 0,
  source: "default",
  canExceed: false,
});

const render = (quotas: ReturnType<typeof dayQuotas>) => {
  const rate = (name: string) => ({
    name,
    config: { type: "fixedWindow", tokens: 1, window: "10s" },
    currentTokens: 1,
  });
  return formatLimits({
    planName: null,
    rateLimits: { api: rate("API rate limit"), batch: rate("Batch rate limit") },
    quotas,
    features: {
      hasStagingEnvironment: { name: "Staging environment", enabled: false },
      support: { name: "Support level", enabled: true, value: "Community" },
      includedUsage: { name: "Included usage credits", enabled: false },
    },
  } as unknown as LimitsResult);
};

describe("day quotas", () => {
  it.each([
    [30, 7, 14, "30 days", "7 days", "14 days"],
    [1, 1, 1, "1 day", "1 day", "1 day"],
  ])(
    "get_limits prints the unit for every day-based quota (%i/%i/%i)",
    (log, query, hook, logText, queryText, hookText) => {
      const text = render(
        dayQuotas({
          logRetentionDays: log,
          queryPeriodDays: query,
          webhookDeliveryRetention: webhookRetention(hook),
        })
      );
      expect(text).toContain(`- Log retention: ${logText} (from the plan)`);
      expect(text).toContain(`- Query period: ${queryText} (from the plan)`);
      expect(text).toContain(`- Webhook delivery retention: ${hookText} (default)`);
    }
  );
});
