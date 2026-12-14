import type { RunTokenInstallResult } from "@trigger.dev/core/v3/workers";
import { describe, expect, it } from "vitest";
import {
  RunTokenRefresher,
  telemetryTokenReportFields,
  type RunTokenUpdate,
} from "./runTokenRefresh.js";

const NOW_SECONDS = 1_800_000_000;
const MINUTE = 60;

function token(claims: Record<string, unknown>) {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "RS256", typ: "run+jwt" })}.${encode(claims)}.signature`;
}

function runToken(expiresInSeconds: number, overrides: Record<string, unknown> = {}) {
  return token({ run_id: "run_a", attempt: 2, exp: NOW_SECONDS + expiresInSeconds, ...overrides });
}

function refresher(initialToken: string | undefined, results: RunTokenInstallResult[] = []) {
  const installed: RunTokenUpdate[] = [];
  const instance = new RunTokenRefresher({
    runId: "run_a",
    attemptNumber: 2,
    initialToken,
    install: async (update) => {
      installed.push(update);
      return results.shift() ?? { result: "success" };
    },
    now: () => NOW_SECONDS * 1_000,
  });
  return { instance, installed };
}

describe("RunTokenRefresher", () => {
  it("reports nothing for attempts started without a run token", () => {
    const { instance } = refresher(undefined);

    expect(instance.report("heartbeat")).toBeUndefined();
    expect(instance.isDue).toBe(false);
  });

  it("says whether the attempt has a token to keep fresh, whatever the clock says", () => {
    expect(refresher(undefined).instance.hasToken).toBe(false);
    // Catches: a restored runner skipping its restore heartbeat because its token looks fresh.
    expect(refresher(runToken(55 * MINUTE)).instance.hasToken).toBe(true);
    expect(refresher(runToken(55 * MINUTE)).instance.isDue).toBe(false);
  });

  it("installs a replacement, then reports its expiry and the success exactly once", async () => {
    const { instance, installed } = refresher(runToken(10 * MINUTE));
    const replacement = runToken(60 * MINUTE);
    expect(instance.isDue).toBe(true);

    const first = instance.report("heartbeat");
    expect(first).toEqual({ expiresAt: NOW_SECONDS + 10 * MINUTE, trigger: "heartbeat" });
    await expect(instance.handleHeartbeatResponse(first, replacement)).resolves.toEqual({
      result: "success",
    });
    expect(installed).toEqual([{ runId: "run_a", attemptNumber: 2, token: replacement }]);
    expect(instance.isDue).toBe(false);

    const second = instance.report("heartbeat");
    expect(second).toEqual({
      expiresAt: NOW_SECONDS + 60 * MINUTE,
      trigger: "heartbeat",
      installation: { result: "success", trigger: "heartbeat" },
    });
    await instance.handleHeartbeatResponse(second, undefined);
    expect(instance.report("heartbeat")?.installation).toBeUndefined();
  });

  it("keeps the old expiry after a failed install so the next heartbeat asks again", async () => {
    const { instance, installed } = refresher(runToken(10 * MINUTE), [
      { result: "failure", reason: "ack_timeout" },
    ]);

    const first = instance.report("restore");
    await instance.handleHeartbeatResponse(first, runToken(60 * MINUTE));

    const retry = instance.report("heartbeat");
    expect(retry).toEqual({
      expiresAt: NOW_SECONDS + 10 * MINUTE,
      trigger: "heartbeat",
      installation: { result: "failure", reason: "ack_timeout", trigger: "restore" },
    });
    expect(instance.isDue).toBe(true);

    await instance.handleHeartbeatResponse(retry, runToken(60 * MINUTE));
    expect(installed).toHaveLength(2);
    expect(instance.isDue).toBe(false);
  });

  it("keeps an unsent install outcome when the heartbeat carrying it fails", async () => {
    const { instance } = refresher(runToken(10 * MINUTE), [
      { result: "failure", reason: "ipc_error" },
    ]);
    await instance.handleHeartbeatResponse(instance.report("heartbeat"), runToken(60 * MINUTE));

    // The heartbeat carrying this report failed, so handleHeartbeatResponse is never called for it.
    instance.report("heartbeat");

    expect(instance.report("heartbeat")?.installation).toEqual({
      result: "failure",
      reason: "ipc_error",
      trigger: "heartbeat",
    });
  });

  it("ignores overlapping replacements until the child acknowledges the active install", async () => {
    const installed: RunTokenUpdate[] = [];
    let acknowledge!: (result: RunTokenInstallResult) => void;
    const ack = new Promise<RunTokenInstallResult>((resolve) => {
      acknowledge = resolve;
    });
    const instance = new RunTokenRefresher({
      runId: "run_a",
      attemptNumber: 2,
      initialToken: runToken(10 * MINUTE),
      install: (update) => {
        installed.push(update);
        return ack;
      },
      now: () => NOW_SECONDS * 1_000,
    });
    const heartbeat = instance.report("heartbeat");
    const restore = instance.report("restore");
    const installation = instance.handleHeartbeatResponse(heartbeat, runToken(60 * MINUTE));

    await expect(
      instance.handleHeartbeatResponse(restore, runToken(61 * MINUTE))
    ).resolves.toBeUndefined();
    expect(installed).toHaveLength(1);
    expect(instance.report("heartbeat")).toBeUndefined();
    expect(instance.isDue).toBe(true);

    acknowledge({ result: "success" });
    await installation;
    expect(instance.report("heartbeat")).toMatchObject({
      expiresAt: NOW_SECONDS + 60 * MINUTE,
      installation: { result: "success", trigger: "heartbeat" },
    });
  });

  it("does not treat an unexpired token in the SDK expiry buffer as usable on restore", async () => {
    const { instance } = refresher(runToken(5 * MINUTE), [
      { result: "failure", reason: "ack_timeout" },
    ]);
    expect(instance.hasUsableToken).toBe(false);
    const replacement = runToken(5 * MINUTE + 1);
    await instance.handleHeartbeatResponse(instance.report("restore"), replacement);
    expect(instance.hasUsableToken).toBe(false);
    await instance.handleHeartbeatResponse(instance.report("restore"), replacement);
    expect(instance.hasUsableToken).toBe(true);
    expect(instance.isDue).toBe(true);
  });

  it("never installs a replacement minted for another run or attempt", async () => {
    const { instance, installed } = refresher(runToken(10 * MINUTE));

    for (const replacement of [
      runToken(60 * MINUTE, { attempt: 1 }),
      runToken(60 * MINUTE, { run_id: "run_b" }),
      runToken(0),
      "not-a-jwt",
    ]) {
      await expect(
        instance.handleHeartbeatResponse(instance.report("heartbeat"), replacement)
      ).resolves.toEqual({ result: "failure", reason: "invalid_token" });
    }

    expect(installed).toEqual([]);
    expect(instance.isDue).toBe(true);
  });

  it("reports the key that signed the installed token, and the replacement's after an install", async () => {
    const signedBy = (kid: string, expiresInSeconds: number) => {
      const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const claims = { run_id: "run_a", attempt: 2, exp: NOW_SECONDS + expiresInSeconds };
      return `${encode({ alg: "RS256", kid })}.${encode(claims)}.signature`;
    };
    const { instance } = refresher(signedBy("key_old", 40 * MINUTE));

    const first = instance.report("heartbeat");
    // Catches: the server being unable to tell which runners still hold a withdrawn key's token.
    expect(first?.keyId).toBe("key_old");

    await instance.handleHeartbeatResponse(first, signedBy("key_new", 60 * MINUTE));
    expect(instance.report("heartbeat")?.keyId).toBe("key_new");
    // A token with no key id in its header reports none.
    expect(refresher(runToken(40 * MINUTE)).instance.report("heartbeat")?.keyId).toBeUndefined();
  });

  it("knows when the installed token has expired", () => {
    // Catches: a machine that slept past its token's expiry reporting an ordinary heartbeat.
    expect(refresher(runToken(-1)).instance.isExpired).toBe(true);
    expect(refresher(runToken(10 * MINUTE)).instance.isExpired).toBe(false);
    expect(refresher(undefined).instance.isExpired).toBe(false);
  });

  describe("holding an environment's long-lived token", () => {
    const DAY = 24 * 60 * MINUTE;
    // An environment token names an environment and no run, and its header names its own key.
    const environmentToken = (expiresInSeconds: number) => {
      const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const claims = { sub: "env_a", exp: NOW_SECONDS + expiresInSeconds };
      return `${encode({ alg: "EdDSA", typ: "JWT", kid: "environment_key" })}.${encode(claims)}.signature`;
    };

    it("reports its expiry in a field of its own, without a key id", () => {
      const { instance } = refresher(environmentToken(6 * DAY));

      // Catches: a run that outlives its environment token never asking for another.
      expect(instance.hasToken).toBe(true);
      // Catches: the report read as a telemetry token's, and the environment token's key id
      // compared with the key that signs telemetry tokens.
      expect(telemetryTokenReportFields(instance, "restore")).toEqual({
        environmentToken: { expiresAt: NOW_SECONDS + 6 * DAY, trigger: "restore" },
      });
    });

    it("is never what a runner holding a telemetry token, or none, reports", () => {
      // Catches: a runner whose attempt has a telemetry token sending the new field.
      expect(
        telemetryTokenReportFields(refresher(runToken(10 * MINUTE)).instance, "heartbeat")
      ).toEqual({
        telemetryToken: { expiresAt: NOW_SECONDS + 10 * MINUTE, trigger: "heartbeat" },
      });
      expect(telemetryTokenReportFields(refresher(undefined).instance, "heartbeat")).toEqual({});
      expect(telemetryTokenReportFields(undefined, "heartbeat")).toEqual({});
    });

    it("installs a newer environment token, and goes on reporting that one", async () => {
      const { instance, installed } = refresher(environmentToken(-MINUTE));
      const replacement = environmentToken(6 * DAY);

      const sent = telemetryTokenReportFields(instance, "restore").environmentToken;
      await expect(instance.handleHeartbeatResponse(sent, replacement)).resolves.toEqual({
        result: "success",
      });

      expect(installed).toEqual([{ runId: "run_a", attemptNumber: 2, token: replacement }]);
      expect(telemetryTokenReportFields(instance, "heartbeat")).toEqual({
        environmentToken: {
          expiresAt: NOW_SECONDS + 6 * DAY,
          trigger: "heartbeat",
          installation: { result: "success", trigger: "restore" },
        },
      });
    });

    it("installs a telemetry token for its attempt, and reports as a telemetry token holder from then on", async () => {
      const { instance, installed } = refresher(environmentToken(5 * MINUTE));
      const replacement = runToken(60 * MINUTE);

      const sent = telemetryTokenReportFields(instance, "heartbeat").environmentToken;
      await instance.handleHeartbeatResponse(sent, replacement);

      expect(installed).toEqual([{ runId: "run_a", attemptNumber: 2, token: replacement }]);
      // Catches: a runner that moved to a telemetry token still asking as an environment token
      // holder, so its telemetry token is never replaced by the key rule.
      expect(telemetryTokenReportFields(instance, "heartbeat").telemetryToken).toMatchObject({
        expiresAt: NOW_SECONDS + 60 * MINUTE,
      });
    });

    it("refuses a telemetry token minted for another attempt", async () => {
      const { instance, installed } = refresher(environmentToken(5 * MINUTE));

      await expect(
        instance.handleHeartbeatResponse(
          instance.report("heartbeat"),
          runToken(60 * MINUTE, { attempt: 1 })
        )
      ).resolves.toEqual({ result: "failure", reason: "invalid_token" });
      expect(installed).toEqual([]);
    });

    it("never replaces a token that names the attempt with one that names no run", async () => {
      const { instance, installed } = refresher(runToken(10 * MINUTE));

      // Catches: a telemetry token or a run token traded for a token that outlives the attempt.
      await expect(
        instance.handleHeartbeatResponse(instance.report("heartbeat"), environmentToken(6 * DAY))
      ).resolves.toEqual({ result: "failure", reason: "invalid_token" });
      expect(installed).toEqual([]);
    });
  });
});
