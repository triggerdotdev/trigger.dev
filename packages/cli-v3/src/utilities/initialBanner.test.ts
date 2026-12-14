import chalk from "chalk";
import diagnosticsChannel from "node:diagnostics_channel";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VERSION } from "../version.js";

// Nothing here reaches the network. Profiles come from a real config file in a temporary
// XDG_CONFIG_HOME. The enabled update check asks a real loopback server that answers as the
// public version endpoint does, through printStandloneInitialBanner's endpoint parameter, which
// every command leaves at its default. Outgoing requests are counted on Node's
// undici:request:create diagnostics channel, which observes fetch without replacing it.
// console.log is where the logger prints, so it is captured to read the lines.

const NEWER_VERSION = "999.0.0";
const SEPARATOR = "-".repeat(54);
const SELF_HOSTED_PROFILE_INFO = "Profile: self-hosted - http://localhost:3030";
// An ANSI escape at chalk level 1 (16 colours), where the banner's hex greys become white
const sgr = (code: number) => `\u001b[${code}m`;

const requestCreated = diagnosticsChannel.channel("undici:request:create");
const countRequest = () => {
  outgoingRequests++;
};

let configHome: string;
let previousChalkLevel: typeof chalk.level;
let printed: string[];
let outgoingRequests: number;
let versionServer: Server | undefined;

beforeEach(() => {
  configHome = mkdtempSync(path.join(tmpdir(), "trigger-banner-"));
  vi.stubEnv("XDG_CONFIG_HOME", configHome);
  vi.stubEnv("HOME", configHome);
  vi.stubEnv("TRIGGER_LOG_LEVEL", "log");
  previousChalkLevel = chalk.level;
  chalk.level = 0;
  printed = [];
  outgoingRequests = 0;
  requestCreated.subscribe(countRequest);
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    printed.push(args.join(" "));
  });
  // The logger reads TRIGGER_LOG_LEVEL when it loads, so each case loads fresh modules
  vi.resetModules();
});

afterEach(async () => {
  await new Promise<void>((resolve) =>
    versionServer ? versionServer.close(() => resolve()) : resolve()
  );
  versionServer = undefined;
  requestCreated.unsubscribe(countRequest);
  chalk.level = previousChalkLevel;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(configHome, { recursive: true, force: true });
});

async function writeProfile(name: string, apiUrl: string) {
  const { writeAuthConfigProfile } = await import("./configFiles.js");
  writeAuthConfigProfile({ accessToken: "tr_pat_test", apiUrl }, name);
}

// characterization: the banner deploy prints (`printStandloneInitialBanner(true, options.profile)`),
// matching what it printed before printStandaloneBanner was split out of it
describe("printStandloneInitialBanner without the update check", () => {
  it.each([
    {
      name: "the default profile",
      profile: "default",
      firstLine: `\nTrigger.dev (${VERSION})`,
    },
    {
      name: "a cloud profile",
      profile: "ci",
      firstLine: `\nTrigger.dev (${VERSION}) | Profile: ci`,
    },
    {
      name: "a self-hosted profile",
      profile: "self-hosted",
      firstLine: `\nTrigger.dev (${VERSION}) | ${SELF_HOSTED_PROFILE_INFO}`,
    },
  ])("prints $name and makes no request", async ({ profile, firstLine }) => {
    await writeProfile("default", "https://api.trigger.dev");
    await writeProfile("ci", "https://api.trigger.dev");
    await writeProfile("self-hosted", "http://localhost:3030");
    const { printStandloneInitialBanner } = await import("./initialBanner.js");

    await printStandloneInitialBanner(false, profile);

    expect(printed).toEqual([firstLine, SEPARATOR]);
    expect(outgoingRequests).toBe(0);
  });
});

// The JSON the public version endpoint returns for `<name>@latest`
async function serveLatestVersion(version: string) {
  const lookups: Array<string | undefined> = [];
  versionServer = createServer((req, res) => {
    lookups.push(req.url);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        name: "trigger.dev",
        specifier: "latest",
        version,
        publishedAt: "2026-01-01T00:00:00.000Z",
        lastSynced: 0,
      })
    );
  });
  await new Promise<void>((resolve) => versionServer!.listen(0, "127.0.0.1", resolve));
  const { port } = versionServer.address() as AddressInfo;
  return { endpoint: `http://127.0.0.1:${port}/`, lookups };
}

describe("printStandloneInitialBanner with the update check", () => {
  // Catches: deploy's banner no longer asking for the CLI's latest version, or dropping the
  // version the check returns before it renders the update notice
  it("asks for the CLI's latest version and prints the update notice", async () => {
    await writeProfile("self-hosted", "http://localhost:3030");
    const { endpoint, lookups } = await serveLatestVersion(NEWER_VERSION);
    const { printStandloneInitialBanner } = await import("./initialBanner.js");

    await printStandloneInitialBanner(true, "self-hosted", endpoint);

    expect(lookups).toEqual(["/trigger.dev@latest?force=true"]);
    expect(printed).toEqual([
      `\nTrigger.dev (${VERSION} -> ${NEWER_VERSION}) | ${SELF_HOSTED_PROFILE_INFO}`,
      SEPARATOR,
    ]);
  });
});

describe("printStandaloneBanner with the update check's result", () => {
  it.each([
    {
      name: "on the latest version",
      banner: {},
      firstLine: `\nTrigger.dev (${VERSION})`,
    },
    {
      name: "with an update available",
      banner: { newVersion: NEWER_VERSION },
      firstLine: `\nTrigger.dev (${VERSION} -> ${NEWER_VERSION})`,
    },
    {
      name: "with a self-hosted profile and an update available",
      banner: { profileInfo: SELF_HOSTED_PROFILE_INFO, newVersion: NEWER_VERSION },
      firstLine: `\nTrigger.dev (${VERSION} -> ${NEWER_VERSION}) | ${SELF_HOSTED_PROFILE_INFO}`,
    },
  ])("prints $name", async ({ banner, firstLine }) => {
    const { printStandaloneBanner } = await import("./initialBanner.js");

    printStandaloneBanner(banner);

    expect(printed).toEqual([firstLine, SEPARATOR]);
  });

  it("keeps its colours", async () => {
    chalk.level = 1;
    const { printStandaloneBanner } = await import("./initialBanner.js");

    printStandaloneBanner({ profileInfo: SELF_HOSTED_PROFILE_INFO, newVersion: NEWER_VERSION });

    const grey = (text: string) => `${sgr(37)}${text}${sgr(39)}`;
    const logo = `${sgr(92)}${sgr(1)}Trigger${sgr(22)}${sgr(39)}${sgr(94)}${sgr(1)}.dev${sgr(22)}${sgr(39)}`;
    const newVersion = `${sgr(32)}${NEWER_VERSION}${sgr(39)}${sgr(37)}`;
    expect(printed).toEqual([
      `\n${logo} ${grey(`(${VERSION} -> ${newVersion})`)}${grey(` | ${SELF_HOSTED_PROFILE_INFO}`)}`,
      grey(SEPARATOR),
    ]);
  });
});
