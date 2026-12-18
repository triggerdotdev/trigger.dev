import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BuildRuntime } from "@trigger.dev/core/v3/schemas";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BASE_IMAGE,
  BUILD_IMAGE,
  DEFAULT_PACKAGES,
  EMSIGN_COMPROMISE_DISTRUSTED_ROOTS,
  EMSIGN_REJECT_DIR,
  TOOLCHAIN_PACKAGES,
  buildImage,
  formatCommandForDiagnostics,
  generateContainerfile,
  withMachineStages,
} from "./buildImage.js";
import { EMSIGN_COMPROMISE_REJECTED_INTERMEDIATES } from "./emsignRejectedIntermediates.js";

describe("formatCommandForDiagnostics", () => {
  it("redacts build argument values without changing the executable arguments", () => {
    const args = ["build", "--build-arg", "PUBLIC=value", "--build-arg", "SECRET=very-secret", "."];

    expect(formatCommandForDiagnostics(args)).toBe(
      "build --build-arg PUBLIC=[REDACTED] --build-arg SECRET=[REDACTED] ."
    );
    expect(args).toEqual([
      "build",
      "--build-arg",
      "PUBLIC=value",
      "--build-arg",
      "SECRET=very-secret",
      ".",
    ]);
  });
});

const images: Array<[BuildRuntime, string, string]> = [
  [
    "node",
    "triggerdotdev/node:24-bookworm@sha256:1f6a2ef17aa800d3aefdfffef610c9b06e3e5a40cb4f57a2ebf882ad7923d47e",
    "triggerdotdev/node:24-bookworm-build@sha256:f3c568e5fb5b2099b4c40c413505c201fa29b02cc88441b5a8c85b840fe50d5f",
  ],
  [
    "node-24",
    "triggerdotdev/node:24-bookworm@sha256:1f6a2ef17aa800d3aefdfffef610c9b06e3e5a40cb4f57a2ebf882ad7923d47e",
    "triggerdotdev/node:24-bookworm-build@sha256:f3c568e5fb5b2099b4c40c413505c201fa29b02cc88441b5a8c85b840fe50d5f",
  ],
  [
    "node-26",
    "triggerdotdev/node:26-bookworm@sha256:cd5768c05afdc5fd437d39df5458679b05ee855144b1e590c8d69c19b0328f8c",
    "triggerdotdev/node:26-bookworm-build@sha256:5340ef78f66683f66bb54145aff8edcb579352a1f2e33f6d0de80623e944d852",
  ],
  [
    "bun",
    "triggerdotdev/bun:1.3-node20-bookworm@sha256:445d326788a0ba252e93c3923546fc06c44a5c303a0f476821f3f677864e160f",
    "triggerdotdev/bun:1.3-node20-bookworm-build@sha256:3fbcebfc0eb098f70d7b3d29e81b26f59ef1c21887703b85621e9cfe50ab7bce",
  ],
  [
    "bun-legacy",
    "triggerdotdev/bun:1.3-node20-bookworm@sha256:445d326788a0ba252e93c3923546fc06c44a5c303a0f476821f3f677864e160f",
    "triggerdotdev/bun:1.3-node20-bookworm-build@sha256:3fbcebfc0eb098f70d7b3d29e81b26f59ef1c21887703b85621e9cfe50ab7bce",
  ],
  [
    "bun-1.4",
    "triggerdotdev/bun:1.4-bookworm@sha256:ea45da91013847ccae499d91e9a569a258880bb0c8763b787947b23415554875",
    "triggerdotdev/bun:1.4-bookworm-build@sha256:84de22f86f6934b3b4e4ede26fd92c8d66d2855e52de207e5754996762a03f78",
  ],
];

describe("generateContainerfile", () => {
  // Catches: a machine image that drops the deployment's code, runs as root, or puts its packages
  // above the code, where every deploy reinstalls them
  it.each(["node", "bun"] as BuildRuntime[])(
    "builds each machine's packages below the code on %s",
    async (runtime) => {
      const containerfile = withMachineStages(
        await generateContainerfile({
          runtime,
          build: {},
          image: undefined,
          indexScript: "index.js",
          entrypoint: "entrypoint.js",
        }),
        [{ id: "coding-box", image: { pkgs: ["ripgrep"] } }]
      );

      const base = containerfile.slice(
        containerfile.indexOf("FROM base AS machinebase-coding-box"),
        containerfile.indexOf("FROM machinebase-coding-box AS machine-coding-box")
      );
      const machine = containerfile.slice(
        containerfile.indexOf("FROM machinebase-coding-box AS machine-coding-box")
      );
      expect(base).toContain("ripgrep");
      expect(base).not.toContain("COPY");
      expect(machine).toContain("COPY --from=indexer");
      expect(machine).toContain(`USER ${runtime === "bun" ? "bun" : "node"}`);
      expect(machine).toContain("ENTRYPOINT");
    }
  );

  // Catches: two machine ids sharing a stage name, so one machine's image ships without the code
  it("gives every machine its own stage names", async () => {
    const containerfile = withMachineStages(
      await generateContainerfile({
        runtime: "node",
        build: {},
        image: undefined,
        indexScript: "index.js",
        entrypoint: "entrypoint.js",
      }),
      [{ id: "tools-base" }, { id: "tools" }, { id: "base-tools" }]
    );

    const stageNames = [...containerfile.matchAll(/^FROM \S+ AS (\S+)$/gm)].map((m) => m[1]);
    expect(new Set(stageNames).size).toBe(stageNames.length);
  });

  it.each(images)("uses the pinned published base images for %s", async (runtime, base, build) => {
    const containerfile = await generateContainerfile({
      runtime,
      build: {},
      image: undefined,
      indexScript: "index.js",
      entrypoint: "entrypoint.js",
    });

    expect(containerfile).toContain(`FROM ${base} AS base`);
    expect(containerfile).toContain(`FROM ${build} AS build`);
  });

  it.each(["node", "bun"] as BuildRuntime[])(
    "runs the indexer in exec form so entry paths with spaces survive on %s",
    async (runtime) => {
      const indexScript = "/app/Documents/Trigger Demo/index.mjs";
      const containerfile = await generateContainerfile({
        runtime,
        build: {},
        image: undefined,
        indexScript,
        entrypoint: "entrypoint.js",
      });

      expect(containerfile).toContain(`"${indexScript}" ]`);
      expect(containerfile).not.toMatch(/^RUN (node|bun run) \//m);
    }
  );

  it.each(["bun", "bun-legacy", "bun-1.4"] as BuildRuntime[])(
    "builds %s on a bun image with the bun user",
    async (runtime) => {
      const containerfile = await generateContainerfile({
        runtime,
        build: {},
        image: undefined,
        indexScript: "index.js",
        entrypoint: "entrypoint.js",
      });

      expect(containerfile).toContain(`FROM ${BASE_IMAGE[runtime]} AS base`);
      expect(containerfile).toContain("USER bun");
      expect(containerfile).toContain("RUN bun install --production --no-save");
      expect(containerfile).toContain(`RUN [ "bun", "run", "index.js" ]`);
    }
  );

  it.each(["bun", "bun-legacy"] as BuildRuntime[])(
    "keeps the run controller on node for the %s node + bun image",
    async (runtime) => {
      const containerfile = await generateContainerfile({
        runtime,
        build: {},
        image: undefined,
        indexScript: "index.js",
        entrypoint: "entrypoint.js",
      });

      expect(containerfile).toContain(`ENTRYPOINT [ "dumb-init", "node", "entrypoint.js" ]`);
    }
  );

  it.each(["bun-1.4"] as BuildRuntime[])(
    "runs the run controller under bun on the node-less %s image",
    async (runtime) => {
      const containerfile = await generateContainerfile({
        runtime,
        build: {},
        image: undefined,
        indexScript: "index.js",
        entrypoint: "entrypoint.js",
      });

      expect(containerfile).toContain(`ENTRYPOINT [ "dumb-init", "bun", "entrypoint.js" ]`);
      expect(containerfile).not.toContain(`"dumb-init", "node"`);
    }
  );

  it.each(["node", "bun"] as BuildRuntime[])(
    "runs no package installation for uncustomized projects on %s",
    async (runtime) => {
      const containerfile = await generateContainerfile({
        runtime,
        build: {},
        image: undefined,
        indexScript: "index.js",
        entrypoint: "entrypoint.js",
      });

      expect(containerfile).not.toContain("apt-get");
      expect(containerfile).not.toContain("FROM base AS build");
    }
  );

  const distrustSteps = (containerfile: string) =>
    containerfile.match(
      /^RUN sed .* \/etc\/ca-certificates\.conf && \\\n {2}update-ca-certificates --fresh$/gm
    ) ?? [];

  it.each(["node", "bun"] as BuildRuntime[])(
    "distrusts the compromised emSign roots in the base and prebuilt build stages on %s",
    async (runtime) => {
      const containerfile = await generateContainerfile({
        runtime,
        build: {},
        image: undefined,
        indexScript: "index.js",
        entrypoint: "entrypoint.js",
      });

      const steps = distrustSteps(containerfile);
      expect(steps).toHaveLength(2);
      for (const root of EMSIGN_COMPROMISE_DISTRUSTED_ROOTS) {
        expect(steps[0]).toContain(`${root}`);
      }
      expect(steps[0]).not.toContain("emSign_Root_CA_-_G1");
      expect(containerfile.match(/^ENV NODE_OPTIONS=--use-openssl-ca$/gm)).toHaveLength(2);
    }
  );

  // Catches: the indexer filling the compile cache in a stage the final image never copies from
  it("ships the compile cache the indexer fills in the final image", async () => {
    const containerfile = await generateContainerfile({
      runtime: "node-24",
      build: {},
      image: undefined,
      indexScript: "index.js",
      entrypoint: "entrypoint.js",
      compileCacheDir: "/app/.trigger/compile-cache",
    });

    const finalStage = containerfile.slice(containerfile.indexOf("AS final"));
    expect(finalStage).toContain(
      "COPY --from=indexer --chown=node:node /app/.trigger/compile-cache /app/.trigger/compile-cache"
    );
  });

  it("keeps --use-openssl-ca when the indexer overrides NODE_OPTIONS", async () => {
    const containerfile = await generateContainerfile({
      runtime: "node",
      build: {},
      image: undefined,
      indexScript: "index.js",
      entrypoint: "entrypoint.js",
    });

    const indexerOptions = containerfile.match(/NODE_OPTIONS="[^"]*"/g) ?? [];
    expect(indexerOptions).toHaveLength(1);
    expect(indexerOptions[0]).toContain("--use-openssl-ca");
  });

  it("distrusts the roots once when the build stage derives from base", async () => {
    const containerfile = await generateContainerfile({
      runtime: "node",
      build: {},
      image: { instructions: ["RUN echo hi"] },
      indexScript: "index.js",
      entrypoint: "entrypoint.js",
    });

    expect(distrustSteps(containerfile)).toHaveLength(1);
    expect(containerfile.indexOf("RUN echo hi")).toBeLessThan(
      containerfile.indexOf("update-ca-certificates")
    );
  });

  const osTrustStoreEnv =
    /^ENV SSL_CERT_FILE=\$\{SSL_CERT_FILE:-\/etc\/ssl\/certs\/ca-certificates\.crt\} REQUESTS_CA_BUNDLE=\$\{REQUESTS_CA_BUNDLE:-\/etc\/ssl\/certs\/ca-certificates\.crt\} PIP_CERT=\$\{PIP_CERT:-\/etc\/ssl\/certs\/ca-certificates\.crt\}$/gm;

  it("keeps a trust bundle set by image instructions", async () => {
    const containerfile = await generateContainerfile({
      runtime: "node",
      build: {},
      image: { instructions: ["ENV REQUESTS_CA_BUNDLE=/app/certs/corp.pem"] },
      indexScript: "index.js",
      entrypoint: "entrypoint.js",
    });

    const instruction = containerfile.indexOf("ENV REQUESTS_CA_BUNDLE=/app/certs/corp.pem");
    expect(instruction).toBeGreaterThan(-1);
    expect(instruction).toBeLessThan(containerfile.search(osTrustStoreEnv));
  });

  it.each(["node", "bun"] as BuildRuntime[])(
    "points certifi users at the OS trust store in the base and prebuilt build stages on %s",
    async (runtime) => {
      const containerfile = await generateContainerfile({
        runtime,
        build: {},
        image: undefined,
        indexScript: "index.js",
        entrypoint: "entrypoint.js",
      });

      expect(containerfile.match(osTrustStoreEnv)).toHaveLength(2);
    }
  );

  it("points certifi users at the OS trust store once when the build stage derives from base", async () => {
    const containerfile = await generateContainerfile({
      runtime: "node",
      build: {},
      image: { instructions: ["RUN echo hi"] },
      indexScript: "index.js",
      entrypoint: "entrypoint.js",
    });

    expect(containerfile.match(osTrustStoreEnv)).toHaveLength(1);
  });

  const rejectSteps = (containerfile: string) =>
    Array.from(
      containerfile.matchAll(
        /^RUN mkdir -p \/usr\/local\/share\/ca-certificates\/emsign-block && \\$/gm
      )
    );

  const pemFromStep = (containerfile: string, file: string) => {
    const block = containerfile.match(
      new RegExp(
        `printf '%s\\\\n' \\\\\\n((?: {4}'[^']*' \\\\\\n)+) {4}> ${EMSIGN_REJECT_DIR}/${file}`
      )
    );
    return block ? block[1]!.match(/'([^']*)'/g)!.map((q) => q.slice(1, -1)) : [];
  };

  it.each(["node", "bun"] as BuildRuntime[])(
    "writes the emSign reject entries before refreshing the store in the base and prebuilt build stages on %s",
    async (runtime) => {
      const containerfile = await generateContainerfile({
        runtime,
        build: {},
        image: undefined,
        indexScript: "index.js",
        entrypoint: "entrypoint.js",
      });

      const rejects = rejectSteps(containerfile);
      const refreshes = Array.from(
        containerfile.matchAll(/^ {2}update-ca-certificates --fresh$/gm)
      );
      expect(rejects).toHaveLength(2);
      expect(refreshes).toHaveLength(2);
      expect(rejects[0]!.index).toBeLessThan(refreshes[0]!.index!);
      expect(rejects[1]!.index).toBeGreaterThan(refreshes[0]!.index!);
      expect(rejects[1]!.index).toBeLessThan(refreshes[1]!.index!);

      for (const { file, pemLines } of EMSIGN_COMPROMISE_REJECTED_INTERMEDIATES) {
        expect(pemFromStep(containerfile, file)).toEqual(pemLines);
      }
    }
  );

  it("writes the reject entries once when the build stage derives from base", async () => {
    const containerfile = await generateContainerfile({
      runtime: "bun",
      build: {},
      image: { instructions: ["RUN echo hi"] },
      indexScript: "index.js",
      entrypoint: "entrypoint.js",
    });

    expect(rejectSteps(containerfile)).toHaveLength(1);
  });

  it("ships reject entries that are safe to embed in a shell command", () => {
    expect(EMSIGN_COMPROMISE_REJECTED_INTERMEDIATES).toHaveLength(8);
    for (const { file, pemLines } of EMSIGN_COMPROMISE_REJECTED_INTERMEDIATES) {
      expect(file).toMatch(/^emsign-block-EM-(DV|OV|EV)-(TLS|CS)-CA-G3[BC]-by-[A-Za-z0-9-]+\.crt$/);
      expect(pemLines[0]).toBe("-----BEGIN TRUSTED CERTIFICATE-----");
      expect(pemLines.at(-1)).toBe("-----END TRUSTED CERTIFICATE-----");
      for (const line of pemLines.slice(1, -1)) {
        expect(line).toMatch(/^[A-Za-z0-9+/=]+$/);
      }
    }
  });

  it("pairs every runtime image with its -build variant", () => {
    for (const runtime of Object.keys(BASE_IMAGE) as BuildRuntime[]) {
      const baseRef = BASE_IMAGE[runtime].split("@")[0];
      const buildRef = BUILD_IMAGE[runtime].split("@")[0];

      expect(buildRef).toBe(`${baseRef}-build`);
      expect(BASE_IMAGE[runtime]).toMatch(/@sha256:[a-f0-9]{64}$/);
      expect(BUILD_IMAGE[runtime]).toMatch(/@sha256:[a-f0-9]{64}$/);
    }
  });

  it("matches the published base image package lists", () => {
    const imagesJson = JSON.parse(
      readFileSync(
        join(fileURLToPath(import.meta.url), "../../../../../base-images/images.json"),
        "utf-8"
      )
    );

    expect(imagesJson.packages.split(" ").sort()).toEqual([...DEFAULT_PACKAGES].sort());
    expect(imagesJson.buildPackages).toBe(TOOLCHAIN_PACKAGES);
  });

  it("applies instructions once and builds FROM base when they are present", async () => {
    const containerfile = await generateContainerfile({
      runtime: "node-22",
      build: {},
      image: {
        pkgs: ["jq", "curl", "git"],
        instructions: ["RUN echo custom > /etc/marker"],
      },
      indexScript: "index.js",
      entrypoint: "entrypoint.js",
    });

    // sorted, defaults filtered out, downgrades allowed for pinned defaults,
    // and repaired first: apt-get install refuses to run on dpkg state broken
    // by an instruction
    const installRun = `apt-get --fix-broken install -y --no-install-recommends && \\
  apt-get install -y --no-install-recommends --allow-downgrades curl jq`;
    const first = containerfile.indexOf(installRun);

    expect(first).toBeGreaterThan(containerfile.indexOf("RUN echo custom > /etc/marker"));
    expect(containerfile.indexOf(installRun, first + 1)).toBe(-1);
    expect(containerfile).toContain("FROM base AS build");
    expect(containerfile).toContain(TOOLCHAIN_PACKAGES);
  });

  it("keeps the prebuilt toolchain image for package-only projects", async () => {
    const containerfile = await generateContainerfile({
      runtime: "node-22",
      build: {},
      image: { pkgs: ["jq"] },
      indexScript: "index.js",
      entrypoint: "entrypoint.js",
    });

    const installLine = "apt-get install -y --no-install-recommends --allow-downgrades jq";
    const first = containerfile.indexOf(installLine);

    // installed in both stages, since base and build are separate images
    expect(first).toBeGreaterThan(-1);
    expect(containerfile.indexOf(installLine, first + 1)).toBeGreaterThan(first);
    expect(containerfile).not.toContain("FROM base AS build");
    // a pristine base has nothing to repair
    expect(containerfile).not.toContain("--fix-broken");
  });

  it("repairs dpkg state after instructions when there are no user packages", async () => {
    const containerfile = await generateContainerfile({
      runtime: "node-22",
      build: {},
      image: { instructions: ["RUN echo custom > /etc/marker"] },
      indexScript: "index.js",
      entrypoint: "entrypoint.js",
    });

    const instructions = containerfile.indexOf("RUN echo custom > /etc/marker");
    const repair = containerfile.indexOf("apt-get --fix-broken install -y");

    expect(instructions).toBeGreaterThan(-1);
    expect(repair).toBeGreaterThan(instructions);
  });

  it.each(["node", "bun-legacy", "bun-1.4"] as BuildRuntime[])(
    "splits node_modules and app code into separate layers for %s",
    async (runtime) => {
      const containerfile = await generateContainerfile({
        runtime,
        build: {},
        image: undefined,
        indexScript: "index.js",
        entrypoint: "entrypoint.js",
      });

      const user = runtime.startsWith("bun") ? "bun:bun" : "node:node";

      expect(containerfile).toContain("FROM scratch AS code");
      expect(containerfile).toContain("COPY --from=build --exclude=node_modules /app /app");
      expect(containerfile).toContain(
        `COPY --from=build --chown=${user} /app/node_modules ./node_modules`
      );
      expect(containerfile).toContain(`COPY --from=code --chown=${user} /app ./`);
      // copying all of /app from build would duplicate node_modules across two layers
      expect(containerfile).not.toContain(`COPY --from=build --chown=${user} /app ./`);
    }
  );

  it.each(["node", "bun-legacy"] as BuildRuntime[])(
    "orders post-install commands, the node_modules guard, and the code stage for %s",
    async (runtime) => {
      const containerfile = await generateContainerfile({
        runtime,
        build: { commands: ["echo post-install"] },
        image: undefined,
        indexScript: "index.js",
        entrypoint: "entrypoint.js",
      });

      const postInstall = containerfile.indexOf("RUN echo post-install");
      // guard after post-install so a command that prunes node_modules can't break the COPY
      const mkdirGuard = containerfile.indexOf("RUN mkdir -p node_modules");
      const codeStage = containerfile.indexOf("FROM scratch AS code");
      const excludeCopy = containerfile.indexOf(
        "COPY --from=build --exclude=node_modules /app /app"
      );

      expect(postInstall).toBeGreaterThan(-1);
      expect(mkdirGuard).toBeGreaterThan(postInstall);
      expect(codeStage).toBeGreaterThan(mkdirGuard);
      expect(excludeCopy).toBeGreaterThan(codeStage);
    }
  );

  it.each(["node", "bun"] as BuildRuntime[])(
    "uses the configured base and build images on %s",
    async (runtime) => {
      const containerfile = await generateContainerfile({
        runtime,
        build: {},
        image: {
          base: "acme/node-fips:26@sha256:abc",
          buildBase: "acme/node:26-dev@sha256:def",
        },
        indexScript: "index.js",
        entrypoint: "entrypoint.js",
      });

      expect(containerfile).toContain("FROM acme/node-fips:26@sha256:abc AS base");
      expect(containerfile).toContain("FROM acme/node:26-dev@sha256:def AS build");
      expect(containerfile).toContain("FROM base AS final");
      expect(containerfile).not.toContain(BASE_IMAGE[runtime]);
      expect(containerfile).not.toContain(BUILD_IMAGE[runtime]);
    }
  );

  it("keeps the published build image when only the base is overridden", async () => {
    const containerfile = await generateContainerfile({
      runtime: "node-26",
      build: {},
      image: { base: "acme/node-fips:26@sha256:abc" },
      indexScript: "index.js",
      entrypoint: "entrypoint.js",
    });

    expect(containerfile).toContain("FROM acme/node-fips:26@sha256:abc AS base");
    expect(containerfile).toContain(`FROM ${BUILD_IMAGE["node-26"]} AS build`);
  });

  it("builds on the configured build image and replays instructions there", async () => {
    const containerfile = await generateContainerfile({
      runtime: "node-26",
      build: {},
      image: {
        base: "acme/node-fips:26@sha256:abc",
        buildBase: "acme/node:26-dev@sha256:def",
        pkgs: ["jq"],
        instructions: ["RUN echo first > /etc/first", "RUN echo second > /etc/second"],
      },
      indexScript: "index.js",
      entrypoint: "entrypoint.js",
    });

    const buildStage = containerfile.slice(containerfile.indexOf("AS build"));

    expect(containerfile).toContain("FROM acme/node-fips:26@sha256:abc AS base");
    expect(containerfile).toContain("FROM acme/node:26-dev@sha256:def AS build");
    expect(containerfile).not.toContain("FROM base AS build");
    expect(containerfile).not.toContain(TOOLCHAIN_PACKAGES);
    expect(buildStage).toContain(
      "apt-get install -y --no-install-recommends --allow-downgrades jq"
    );
    expect(containerfile.indexOf("RUN echo first > /etc/first")).toBeLessThan(
      containerfile.indexOf("AS build")
    );

    const buildFrom = "FROM acme/node:26-dev@sha256:def AS build";
    const baseEnv = "ENV DEBIAN_FRONTEND=noninteractive\n\n";
    const baseStart = containerfile.indexOf(baseEnv) + baseEnv.length;
    const baseCustomization = containerfile.slice(
      baseStart,
      containerfile.indexOf(buildFrom) - "\n\n".length
    );

    expect(containerfile).toContain(`${buildFrom}\n\n${baseEnv}${baseCustomization}\n\n`);
  });

  it("builds from the base stage when instructions have no configured build image", async () => {
    const containerfile = await generateContainerfile({
      runtime: "node-26",
      build: {},
      image: {
        base: "acme/node-fips:26@sha256:abc",
        instructions: ["RUN echo custom > /etc/marker"],
      },
      indexScript: "index.js",
      entrypoint: "entrypoint.js",
    });

    expect(containerfile).toContain("FROM acme/node-fips:26@sha256:abc AS base");
    expect(containerfile).toContain("FROM base AS build");
    expect(containerfile).toContain(TOOLCHAIN_PACKAGES);
  });

  it.each(["node", "bun"] as BuildRuntime[])(
    "leaves the trust store of configured base and build images alone on %s",
    async (runtime) => {
      const containerfile = await generateContainerfile({
        runtime,
        build: {},
        image: {
          base: "acme/node-fips:26@sha256:abc",
          buildBase: "acme/node:26-dev@sha256:def",
        },
        indexScript: "index.js",
        entrypoint: "entrypoint.js",
      });

      expect(distrustSteps(containerfile)).toHaveLength(0);
      expect(rejectSteps(containerfile)).toHaveLength(0);
      expect(containerfile).not.toContain(EMSIGN_REJECT_DIR);
      expect(containerfile).not.toContain("--use-openssl-ca");
      expect(containerfile).not.toMatch(osTrustStoreEnv);
    }
  );

  it("hardens only the published build image when just the base is configured", async () => {
    const containerfile = await generateContainerfile({
      runtime: "node-26",
      build: {},
      image: { base: "acme/node-fips:26@sha256:abc" },
      indexScript: "index.js",
      entrypoint: "entrypoint.js",
    });

    const buildStart = containerfile.indexOf(`FROM ${BUILD_IMAGE["node-26"]} AS build`);
    const steps = Array.from(containerfile.matchAll(/^ {2}update-ca-certificates --fresh$/gm));

    expect(steps).toHaveLength(1);
    expect(steps[0]!.index).toBeGreaterThan(buildStart);
    expect(containerfile).toContain('NODE_OPTIONS="--max_old_space_size=8192 --use-openssl-ca"');
  });

  it("hardens only the published base image when just the build image is configured", async () => {
    const containerfile = await generateContainerfile({
      runtime: "node-26",
      build: {},
      image: { buildBase: "acme/node:26-dev@sha256:def" },
      indexScript: "index.js",
      entrypoint: "entrypoint.js",
    });

    const buildStart = containerfile.indexOf("FROM acme/node:26-dev@sha256:def AS build");
    const steps = Array.from(containerfile.matchAll(/^ {2}update-ca-certificates --fresh$/gm));

    expect(steps).toHaveLength(1);
    expect(steps[0]!.index).toBeLessThan(buildStart);
    expect(containerfile).toContain('NODE_OPTIONS="--max_old_space_size=8192"');
  });

  it("leaves the trust store alone when the build stage derives from a configured base", async () => {
    const containerfile = await generateContainerfile({
      runtime: "node-26",
      build: {},
      image: {
        base: "acme/node-fips:26@sha256:abc",
        instructions: ["RUN echo custom > /etc/marker"],
      },
      indexScript: "index.js",
      entrypoint: "entrypoint.js",
    });

    expect(containerfile).toContain("FROM base AS build");
    expect(distrustSteps(containerfile)).toHaveLength(0);
    expect(rejectSteps(containerfile)).toHaveLength(0);
    expect(containerfile).not.toContain("--use-openssl-ca");
  });
});

const DEPLOY_CONTAINERFILE_SHA256: Partial<Record<BuildRuntime, string>> = {
  node: "f13594b133563eb34456ac9652f5d1ffad927c6660f7fdeed06c881307661207",
  bun: "5086a0620c2f38fb9ec5fb46e4a73e8d35569908126f076b60df9cd3cbd2d2ad",
};

describe("generateContainerfile for deploy", () => {
  // characterization: deploy's Containerfile, byte for byte, as it was before trigger build --image
  // gained its own index step; only that variant may differ
  it.each(["node", "bun"] as BuildRuntime[])(
    "keeps the deploy Containerfile unchanged on %s",
    async (runtime) => {
      const containerfile = await generateContainerfile({
        runtime,
        build: { env: { BUILD_VAR: "x" }, commands: ["node scripts/build.js"] },
        image: undefined,
        indexScript: "/app/src/entryPoints/managed-index-controller.mjs",
        entrypoint: "/app/src/entryPoints/managed-run-controller.mjs",
      });

      expect(createHash("sha256").update(containerfile).digest("hex")).toBe(
        DEPLOY_CONTAINERFILE_SHA256[runtime]
      );
    }
  );
});

const BUILDER = "trigger-test-builder";
const BUILD = "buildx build …";

// Stands in for docker on PATH: records each call's arguments, answers `buildx ls` and `buildx
// inspect` from files next to it, and refuses the build itself so a local deploy build stops there
async function writeFakeDocker(dir: string) {
  await writeFile(
    join(dir, "docker"),
    [
      "#!/bin/sh",
      `dir=${JSON.stringify(dir)}`,
      'printf "%s\\n" "$*" >> "$dir/argv"',
      'case "$1 $2" in',
      '  "buildx ls") cat "$dir/ls-output"; exit "$(cat "$dir/ls-exit")" ;;',
      '  "buildx inspect") cat "$dir/inspect-output" ;;',
      '  "buildx create") echo builder-created ;;',
      '  "buildx build") echo build-refused; exit 1 ;;',
      "esac",
      "exit 0",
      "",
    ].join("\n"),
    { mode: 0o755 }
  );
}

// POSIX only: the stand-in docker is a shell script
describe.skipIf(process.platform === "win32")("buildImage's local buildx builder", () => {
  let scratch: string | undefined;

  afterEach(async () => {
    vi.unstubAllEnvs();
    if (scratch) {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  // characterization: the docker commands deploy's local build runs to get its builder ready, as
  // it did before trigger build --image shared them through ensureBuildxBuilder
  it.each([
    {
      name: "creates a missing builder",
      listed: "other-builder",
      calls: [
        "buildx ls --format {{.Name}}",
        `buildx create --name ${BUILDER} --driver docker-container`,
        BUILD,
      ],
      error: "Error building image",
    },
    {
      name: "keeps an existing builder",
      listed: BUILDER,
      calls: ["buildx ls --format {{.Name}}", BUILD],
      error: "Error building image",
    },
    {
      name: "keeps a builder already on the network",
      listed: BUILDER,
      network: "trigger-net",
      inspect: 'Driver Options:  network="trigger-net"',
      calls: ["buildx ls --format {{.Name}}", `buildx inspect ${BUILDER}`, BUILD],
      error: "Error building image",
    },
    {
      name: "recreates a builder on another network",
      listed: BUILDER,
      network: "trigger-net",
      inspect: 'Driver Options:  network="other-net"',
      calls: [
        "buildx ls --format {{.Name}}",
        `buildx inspect ${BUILDER}`,
        `buildx rm ${BUILDER}`,
        `buildx create --name ${BUILDER} --driver docker-container --driver-opt=network=trigger-net`,
        BUILD,
      ],
      error: "Error building image",
    },
    {
      name: "stops when the builders can't be listed",
      listed: BUILDER,
      lsExit: 1,
      calls: ["buildx ls --format {{.Name}}"],
      error: "Failed to list buildx builders",
    },
  ])("$name", async ({ listed, lsExit = 0, network, inspect = "", calls, error }) => {
    scratch = await mkdtemp(join(tmpdir(), "trigger-buildx-builder-test-"));
    await Promise.all([
      writeFakeDocker(scratch),
      writeFile(join(scratch, "ls-output"), `${listed}\n`),
      writeFile(join(scratch, "ls-exit"), String(lsExit)),
      writeFile(join(scratch, "inspect-output"), `${inspect}\n`),
    ]);
    vi.stubEnv("PATH", `${scratch}${delimiter}${process.env.PATH ?? ""}`);
    const logs: string[] = [];

    const result = await buildImage({
      isLocalBuild: true,
      imagePlatform: "linux/amd64",
      push: false,
      authenticateToRegistry: false,
      network,
      builder: BUILDER,
      imageTag: "localhost:5000/proj:1",
      deploymentId: "deployment_1",
      deploymentVersion: "1",
      contentHash: "hash",
      compilationPath: scratch,
      projectId: "project_1",
      projectRef: "proj_ref",
      apiUrl: "https://api.example.com",
      apiKey: "tr_prod_key_value",
      apiClient: {} as never,
      onLog: (line) => logs.push(line),
    });

    const recorded = (await readFile(join(scratch, "argv"), "utf8")).trimEnd().split("\n");
    expect(recorded.map((call) => (call.startsWith("buildx build ") ? BUILD : call))).toEqual(
      calls
    );
    expect(result).toMatchObject({ ok: false, error });
    expect(logs.includes("builder-created")).toBe(calls.some((call) => call.includes("create")));
  });
});
