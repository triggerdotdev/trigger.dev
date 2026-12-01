import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { withCiResourceLimits } from "./utils";

/**
 * A throwaway Redis Cluster, for tests that must catch CROSSSLOT: a standalone Redis runs a
 * multi-slot script without complaint.
 *
 * All nodes run in one Valkey container, as in the local stack's `valkey-cluster` service
 * (docker/config/valkey-cluster-init.sh): each node listens on a host port published 1:1 and
 * announces 127.0.0.1:<port>, so a client on the host follows MOVED redirects to the right node.
 * Without Docker, outside CI only, it falls back to local `valkey-server`/`redis-server` processes.
 */
export type LocalRedisCluster = {
  nodes: Array<{ host: string; port: number }>;
  /** Run a CLI command against one node and return its output. */
  cli(port: number, ...args: string[]): string;
  /** Kill a node outright, the way a crash would. */
  kill(port: number): void;
  /** Freeze a node with SIGSTOP: its sockets stay open and nothing answers. */
  pause(port: number): void;
  /** Resume a node frozen by `pause`. */
  resume(port: number): void;
  stop(): Promise<void>;
};

type ClusterOptions = { primaries?: number; replicas?: number; nodeTimeoutMs?: number };

/** The image of the local stack's `valkey-cluster` service in docker/docker-compose.yml. */
const VALKEY_IMAGE =
  "valkey/valkey:9.0.3@sha256:3b55fbaa0cd93cf0d9d961f405e4dfcc70efe325e2d84da207a0a8e6d8fde4f9";
const INIT_SCRIPT = resolve(__dirname, "../../../docker/config/valkey-cluster-init.sh");

const BIN_DIRS = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"];

function findBinary(names: string[]): string | undefined {
  for (const name of names) {
    for (const dir of BIN_DIRS) {
      const path = join(dir, name);
      if (existsSync(path)) return path;
    }
  }
  return undefined;
}

function binaries() {
  const server = findBinary(["valkey-server", "redis-server"]);
  const cli = findBinary(["valkey-cli", "redis-cli"]);
  return server && cli ? { server, cli } : undefined;
}

let dockerAvailable: boolean | undefined;

/** Checked through the docker CLI, which `cli`, `kill` and `pause` need to stay synchronous. */
function hasDocker(): boolean {
  if (dockerAvailable === undefined) {
    try {
      execFileSync("docker", ["version", "--format", "{{.Server.Version}}"], {
        stdio: "ignore",
        timeout: 15_000,
      });
      dockerAvailable = true;
    } catch {
      dockerAvailable = false;
    }
  }
  return dockerAvailable;
}

/**
 * Whether `startLocalRedisCluster` can run here. Always true in CI, so a runner without Docker
 * fails the file instead of skipping it.
 */
export function hasLocalRedisServer(): boolean {
  return !!process.env.CI || hasDocker() || binaries() !== undefined;
}

export async function startLocalRedisCluster(
  options: ClusterOptions = {}
): Promise<LocalRedisCluster> {
  if (hasDocker()) return startContainerCluster(options);
  if (process.env.CI) throw new Error("startLocalRedisCluster needs Docker in CI");
  return startProcessCluster(options);
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      server.close(() => resolve(port));
    });
  });
}

async function until(
  check: () => boolean | Promise<boolean>,
  timeoutMs: number,
  message = "local Redis Cluster did not come up"
) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      if (await check()) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(message);
}

/**
 * `cluster_state:ok` comes before the nodes list each other's replicas and before the replicas'
 * first sync, and a replica that hasn't synced is never promoted. Wait for both.
 */
async function waitForReplicas(
  ports: number[],
  replicas: number,
  cli: (port: number, ...args: string[]) => string
) {
  if (replicas === 0) return;
  const expected = (ports.length / (1 + replicas)) * replicas;
  const isReplica = (line: string) =>
    (line.split(" ")[2] ?? "").split(",").some((flag) => flag === "slave" || flag === "replica");
  await until(
    () =>
      ports.every((port) => {
        const lines = cli(port, "cluster", "nodes").split("\n");
        if (lines.filter(isReplica).length !== expected) return false;
        const self = lines.find((line) => line.split(" ")[2]?.includes("myself"));
        return (
          !self ||
          !isReplica(self) ||
          cli(port, "info", "replication").includes("master_link_status:up")
        );
      }),
    30_000,
    `local Redis Cluster replicas did not sync within 30s: expected every node to list ${expected} synced replicas`
  );
}

/** The cluster bus port valkey-cluster-init.sh gives a node. It is used only inside the container. */
function busPortOf(port: number) {
  return port + 10000 > 65535 ? port - 10000 : port + 10000;
}

/** Free host ports, none of whose bus ports clash with another node's port in the container. */
async function containerPorts(count: number): Promise<number[]> {
  const ports: number[] = [];
  const taken = new Set<number>();
  while (ports.length < count) {
    const port = await freePort();
    const bus = busPortOf(port);
    if (taken.has(port) || taken.has(bus) || bus < 1024) continue;
    ports.push(port);
    taken.add(port);
    taken.add(bus);
  }
  return ports;
}

/** Docker's error when a host port it was asked to publish is taken. */
const PORT_BIND_ERROR = /port is already allocated|address already in use/i;

async function startContainerCluster(options: ClusterOptions): Promise<LocalRedisCluster> {
  const replicas = options.replicas ?? 0;
  const count = (options.primaries ?? 3) * (1 + replicas);

  // `freePort` releases each port before Docker publishes it, so a parallel test can take one in
  // between. Retry that case with fresh ports.
  let ports: number[] = [];
  let started: StartedTestContainer | undefined;
  for (let attempt = 1; !started; attempt++) {
    ports = await containerPorts(count);
    try {
      started = await withCiResourceLimits(new GenericContainer(VALKEY_IMAGE))
        .withExposedPorts(...ports.map((port) => ({ container: port, host: port })))
        .withCopyFilesToContainer([{ source: INIT_SCRIPT, target: "/init.sh", mode: 0o555 }])
        .withEnvironment({
          VALKEY_CLUSTER_PORTS: ports.join(" "),
          VALKEY_CLUSTER_REPLICAS: String(replicas),
          VALKEY_CLUSTER_NODE_TIMEOUT: String(options.nodeTimeoutMs ?? 2000),
        })
        .withCommand(["sh", "/init.sh"])
        .withWaitStrategy(Wait.forLogMessage(/cluster_size/))
        .withStartupTimeout(120_000)
        .start();
    } catch (error) {
      if (attempt >= 3 || !PORT_BIND_ERROR.test(String(error))) throw error;
    }
  }
  const container = started;

  const exec = (args: string[]) =>
    execFileSync("docker", ["exec", container.getId(), ...args], {
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 10_000,
    })
      .toString()
      .trim();
  const cli = (port: number, ...args: string[]) =>
    exec(["valkey-cli", "-p", String(port), ...args]);
  const signal = (port: number, name: string) =>
    exec(["sh", "-c", `kill -${name} "$(cat /data/${port}/valkey.pid)"`]);

  try {
    // `cluster create` returns before every node has seen the others' slots.
    const allOk = ports
      .map((port) => `valkey-cli -p ${port} cluster info | grep -q cluster_state:ok`)
      .join(" && ");
    await until(async () => (await container.exec(["sh", "-c", allOk])).exitCode === 0, 30_000);
    await waitForReplicas(ports, replicas, cli);
  } catch (error) {
    await container.stop().catch(() => {});
    throw error;
  }

  const killed = new Set<number>();
  return {
    nodes: ports.map((port) => ({ host: "127.0.0.1", port })),
    cli,
    kill(port) {
      signal(port, "KILL");
      killed.add(port);
      // Docker's proxy keeps accepting on a published port after its node dies; with no node left,
      // remove the container so the ports refuse connections, as they do after a process crash.
      if (killed.size === ports.length) {
        execFileSync("docker", ["kill", container.getId()], { stdio: "ignore" });
      }
    },
    pause: (port) => signal(port, "STOP"),
    resume: (port) => signal(port, "CONT"),
    async stop() {
      // Already gone when `kill` took down every node.
      await container.stop().catch(() => {});
    },
  };
}

async function startProcessCluster(options: ClusterOptions): Promise<LocalRedisCluster> {
  const bins = binaries();
  if (!bins) {
    throw new Error(
      "startLocalRedisCluster needs Docker, or valkey-server or redis-server on PATH"
    );
  }

  const primaries = options.primaries ?? 3;
  const replicas = options.replicas ?? 0;
  const dir = mkdtempSync(join(tmpdir(), "local-redis-cluster-"));
  const ports: number[] = [];
  const procs = new Map<number, ChildProcess>();

  for (let i = 0; i < primaries * (1 + replicas); i++) {
    const port = await freePort();
    const busPort = await freePort();
    ports.push(port);
    procs.set(
      port,
      spawn(
        bins.server,
        [
          "--port",
          String(port),
          "--cluster-enabled",
          "yes",
          "--cluster-port",
          String(busPort),
          "--cluster-config-file",
          join(dir, `nodes-${port}.conf`),
          "--cluster-node-timeout",
          String(options.nodeTimeoutMs ?? 2000),
          "--dir",
          dir,
          "--save",
          "",
          "--appendonly",
          "no",
          "--maxmemory-policy",
          "noeviction",
          "--repl-diskless-sync-delay",
          "0",
        ],
        { stdio: "ignore" }
      )
    );
  }

  const cli = (port: number, ...args: string[]) =>
    execFileSync(bins.cli, ["-p", String(port), ...args], {
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 10_000,
    })
      .toString()
      .trim();

  try {
    for (const port of ports) {
      await until(() => cli(port, "ping") === "PONG", 20_000);
    }
    execFileSync(
      bins.cli,
      [
        "--cluster",
        "create",
        ...ports.map((port) => `127.0.0.1:${port}`),
        "--cluster-replicas",
        String(replicas),
        "--cluster-yes",
      ],
      { stdio: "ignore" }
    );
    await until(
      () => ports.every((port) => cli(port, "cluster", "info").includes("cluster_state:ok")),
      30_000
    );
    await waitForReplicas(ports, replicas, cli);
  } catch (error) {
    for (const proc of procs.values()) proc.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }

  return {
    nodes: ports.map((port) => ({ host: "127.0.0.1", port })),
    cli,
    kill(port) {
      procs.get(port)?.kill("SIGKILL");
    },
    pause(port) {
      procs.get(port)?.kill("SIGSTOP");
    },
    resume(port) {
      procs.get(port)?.kill("SIGCONT");
    },
    async stop() {
      for (const port of ports) {
        try {
          cli(port, "shutdown", "nosave");
        } catch {}
      }
      for (const proc of procs.values()) proc.kill("SIGKILL");
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
