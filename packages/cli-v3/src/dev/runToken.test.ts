import { describe, expect, it } from "vitest";
import { stripDevCredentials } from "./runToken.js";

describe("dev credential delivery", () => {
  it("keeps credentials out of resolved variables and local overrides", () => {
    const env = {
      TRIGGER_ACCESS_TOKEN: "login-token",
      TRIGGER_SECRET_KEY: "key-from-env-fetch",
      TRIGGER_RUN_TOKEN: "token-from-dotenv",
      LOGIN_ALIAS: `tr_pat_${"a".repeat(40)}`,
      ORG_ALIAS: `tr_oat_${"a".repeat(42)}`,
      WORKER_ALIAS: `tr_dev_sk_${"a".repeat(24)}`,
      ROOT_ALIAS: `tr_dev_${"a".repeat(24)}`,
      TRIGGER_DEV_BRANCH: "tr_dev_feature",
      CUSTOMER_SECRET: "example-secret",
    };

    stripDevCredentials(env);

    expect(env).toEqual({
      TRIGGER_DEV_BRANCH: "tr_dev_feature",
      CUSTOMER_SECRET: "example-secret",
    });
  });
});
