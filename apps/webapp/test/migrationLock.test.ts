// Runs the image's migration scripts (docker/scripts/migration-lock.mjs and docker/scripts/migrate.sh)
// as real processes against a real Postgres. The container calls them with plain `sh` and `node`,
// so they take no path alias and no bundler.
import { postgresTest } from "@internal/testcontainers";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { type ChildProcess, spawn } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 90_000 });

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const lockScript = join(repoRoot, "docker/scripts/migration-lock.mjs");
const TIMEOUT_EXIT_CODE = 75;

type Started = { child: ChildProcess; output: () => string; exit: Promise<number | null> };

let workDir: string;
let releaseFile: string;
let orderFile: string;
let running: Started[];

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "migration-lock-"));
  releaseFile = join(workDir, "release");
  orderFile = join(workDir, "order");
  writeFileSync(orderFile, "");
  running = [];
});

afterEach(async () => {
  // Lets a command whose lock holder was killed finish, then stops whatever is left.
  writeFileSync(releaseFile, "");
  for (const { child } of running) child.kill("SIGKILL");
  await Promise.all(running.map(({ exit }) => exit));
  rmSync(workDir, { recursive: true, force: true });
});

function start(command: string, args: string[], env: Record<string, string>): Started {
  // Only what is passed: the test runner's own environment must not reach the scripts.
  const child = spawn(command, args, {
    env: { PATH: process.env.PATH ?? "", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let text = "";
  child.stdout?.on("data", (chunk) => (text += chunk));
  child.stderr?.on("data", (chunk) => (text += chunk));
  const exit = new Promise<number | null>((done) => child.on("exit", (code) => done(code)));
  const started = { child, output: () => text, exit };
  running.push(started);
  return started;
}

function withLock(
  url: string,
  command: string[],
  env: Record<string, string> = {},
  flags: string[] = []
) {
  return start(
    process.execPath,
    [lockScript, "--url-from", "LOCK_URL", ...flags, "--", ...command],
    {
      LOCK_URL: url,
      ...env,
    }
  );
}

// A command that says when it started, runs until the release file exists, and says when it ended.
// Like the image's migrate.sh, it notes a stop signal and finishes what it is doing.
function hold(label: string) {
  const script = `
    const fs = require("node:fs");
    const [release, order, label] = process.argv.slice(1);
    fs.appendFileSync(order, label + " start\\n");
    process.on("SIGTERM", () => fs.appendFileSync(order, label + " told to stop\\n"));
    const timer = setInterval(() => {
      if (!fs.existsSync(release)) return;
      fs.appendFileSync(order, label + " end\\n");
      clearInterval(timer);
    }, 25);
  `;
  return [process.execPath, "-e", script, releaseFile, orderFile, label];
}

const order = () => readFileSync(orderFile, "utf8").split("\n").filter(Boolean);

async function until(condition: () => boolean, what: string, ms = 30_000) {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 50));
  }
}

// The connection strings the webapp is configured with carry parameters only Prisma understands.
function prismaStyle(url: string) {
  const parsed = new URL(url);
  parsed.searchParams.set("schema", "public");
  parsed.searchParams.set("connection_limit", "5");
  return parsed.toString();
}

describe("migration-lock.mjs", () => {
  postgresTest(
    "a second container waits its turn without blocking inside Postgres",
    async ({ postgresContainer, prisma }) => {
      const url = prismaStyle(postgresContainer.getConnectionUri());

      const first = withLock(url, hold("first"));
      // Catches: the lock connection refused because `schema` or `connection_limit` reached the
      // server as a startup setting, which leaves every start running without the lock.
      await until(
        () => first.output().includes("acquired"),
        "the first container to take the lock"
      );

      const second = withLock(url, hold("second"));
      await until(() => second.output().includes("holds the migration lock"), "the second to wait");

      // Catches: a waiter blocked in pg_advisory_lock. That statement is an open transaction, a
      // concurrent index build waits for every open transaction, and a migration that builds one
      // while holding the lock would deadlock with its own waiters.
      await prisma.$executeRawUnsafe(`CREATE TABLE migration_lock_probe (id int)`);
      await Promise.race([
        prisma.$executeRawUnsafe(
          `CREATE INDEX CONCURRENTLY migration_lock_probe_idx ON migration_lock_probe (id)`
        ),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("the index build waited for the lock waiter")), 15_000)
        ),
      ]);

      expect(order()).toEqual(["first start"]);
      writeFileSync(releaseFile, "");

      expect(await first.exit).toBe(0);
      expect(await second.exit).toBe(0);
      // Catches: two containers running their migrations at the same time.
      expect(order()).toEqual(["first start", "first end", "second start", "second end"]);
    }
  );

  postgresTest(
    "the next container takes the lock when the holder is killed",
    async ({ postgresContainer }) => {
      const url = postgresContainer.getConnectionUri();

      const first = withLock(url, hold("first"));
      await until(
        () => first.output().includes("acquired"),
        "the first container to take the lock"
      );
      const second = withLock(url, hold("second"));
      await until(() => second.output().includes("holds the migration lock"), "the second to wait");

      // Catches: a lock that outlives its holder, which would stop every later start.
      first.child.kill("SIGKILL");
      await until(() => second.output().includes("acquired"), "the second to take the lock");

      writeFileSync(releaseFile, "");
      expect(await second.exit).toBe(0);
    }
  );

  postgresTest(
    "gives up after the timeout without running the command",
    async ({ postgresContainer }) => {
      const url = postgresContainer.getConnectionUri();

      const first = withLock(url, hold("first"));
      await until(
        () => first.output().includes("acquired"),
        "the first container to take the lock"
      );
      const second = withLock(url, hold("second"), { MIGRATION_LOCK_TIMEOUT_SECONDS: "1" });

      // Catches: a container that migrates anyway once it is tired of waiting.
      expect(await second.exit).toBe(TIMEOUT_EXIT_CODE);
      expect(second.output()).toContain("MIGRATION_LOCK_TIMEOUT_SECONDS");
      expect(order()).toEqual(["first start"]);
    }
  );

  postgresTest(
    "creates the database first when the server does not have it yet",
    async ({ postgresContainer, prisma }) => {
      const url = new URL(postgresContainer.getConnectionUri());
      url.pathname = "/migration_lock_new_database";

      // Catches: every container exiting on a fresh server because there is no database to take
      // the lock in (the migration itself would have created it).
      const run = withLock(url.toString(), [process.execPath, "-e", ""]);
      expect(await run.exit).toBe(0);
      expect(run.output()).toContain("acquired");

      const rows = await prisma.$queryRawUnsafe<{ datname: string }[]>(
        `SELECT datname FROM pg_database WHERE datname = 'migration_lock_new_database'`
      );
      expect(rows).toHaveLength(1);
    }
  );

  postgresTest(
    "a stop while it waits for the lock ends the wait at once",
    async ({ postgresContainer }) => {
      const url = postgresContainer.getConnectionUri();

      const first = withLock(url, hold("first"));
      await until(
        () => first.output().includes("acquired"),
        "the first container to take the lock"
      );
      const second = withLock(url, hold("second"));
      await until(() => second.output().includes("holds the migration lock"), "the second to wait");

      // Catches: a container that was told to stop waiting out its whole grace period, or
      // migrating once the lock is free.
      const stopped = Date.now();
      second.child.kill("SIGTERM");
      expect(await second.exit).toBe(143);
      expect(Date.now() - stopped).toBeLessThan(5_000);
      expect(second.output()).toContain("nothing was migrated by this container");
      expect(order()).toEqual(["first start"]);
    }
  );

  postgresTest(
    "a stop while the command runs waits for the command and keeps the lock",
    async ({ postgresContainer }) => {
      const url = postgresContainer.getConnectionUri();

      const first = withLock(url, hold("first"), {}, ["--finish-step"]);
      await until(() => order().includes("first start"), "the first command to start");
      first.child.kill("SIGTERM");
      await until(() => order().includes("first told to stop"), "the command to get the signal");
      expect(first.output()).toContain("finishing the current step first");

      // Catches: the lock dropped, or the migration cut off, when the container is told to stop
      // in the middle of a migration.
      const second = withLock(url, hold("second"));
      await until(() => second.output().includes("holds the migration lock"), "the second to wait");
      expect(order()).toEqual(["first start", "first told to stop"]);

      writeFileSync(releaseFile, "");
      expect(await first.exit).toBe(0);
      expect(await second.exit).toBe(0);
      expect(order().slice(2)).toEqual(["first end", "second start", "second end"]);
    }
  );

  it("takes no lock when the connection string says it goes through PgBouncer", async () => {
    // Catches: a lock taken through PgBouncer in transaction mode, where it excludes nobody and
    // can stay behind on a pooled backend. Nothing listens on this address, so a connection
    // attempt would show up as a different warning.
    const run = withLock("postgresql://postgres:postgres@127.0.0.1:1/main?pgbouncer=true", [
      process.execPath,
      "-e",
      "process.exit(3)",
    ]);

    expect(await run.exit).toBe(3);
    expect(run.output()).toContain("LOCK_URL goes through a connection pooler in transaction mode");
    expect(run.output()).not.toContain("could not open the lock connection");
  });

  it("runs the command without the lock when the lock connection cannot be opened", async () => {
    // Catches: a start that fails, or prints the connection string, because of the lock alone.
    const run = withLock("postgresql://postgres:not-for-the-log@127.0.0.1:1/main", [
      process.execPath,
      "-e",
      "process.exit(3)",
    ]);

    expect(await run.exit).toBe(3);
    expect(run.output()).toContain("without the lock");
    expect(run.output()).not.toContain("not-for-the-log");
  });
});

// Makes a Postgres that only accepts TLS: a CA, a server certificate it signed, a second CA that
// signed nothing, and a client certificate (PKCS #12) that the role `certuser` must present.
const TLS_ONLY_INIT = `#!/bin/sh
set -e
cd "$PGDATA"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -keyout ca.key -out ca.crt -subj "/CN=test CA" 2>/dev/null
openssl req -newkey rsa:2048 -nodes -keyout server.key -out server.csr -subj "/CN=localhost" 2>/dev/null
printf 'subjectAltName=DNS:localhost,IP:127.0.0.1' > san.ext
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 2 -extfile san.ext -out server.crt 2>/dev/null
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -keyout other.key -out other.crt -subj "/CN=another CA" 2>/dev/null
openssl req -newkey rsa:2048 -nodes -keyout client.key -out client.csr -subj "/CN=certuser" 2>/dev/null
openssl x509 -req -in client.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 2 -out client.crt 2>/dev/null
openssl pkcs12 -export -inkey client.key -in client.crt -passout pass:p12-password -out client.p12
chmod 600 server.key
psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "CREATE ROLE certuser LOGIN SUPERUSER"
printf "ssl = on\\nssl_ca_file = 'ca.crt'\\n" >> postgresql.conf
printf 'local all all trust\\nhostssl all certuser all cert\\nhostssl all all all scram-sha-256\\n' > pg_hba.conf
`;

describe("migration-lock.mjs and TLS", () => {
  it("connects with the TLS options of the connection string", async () => {
    const container = await new PostgreSqlContainer("docker.io/postgres:14")
      .withCopyContentToContainer([
        { content: TLS_ONLY_INIT, target: "/docker-entrypoint-initdb.d/tls.sh", mode: 0o755 },
      ])
      .start();
    try {
      for (const file of ["ca.crt", "other.crt", "client.p12"]) {
        const { output } = await container.exec([
          "base64",
          "-w0",
          `/var/lib/postgresql/data/${file}`,
        ]);
        writeFileSync(join(workDir, file), Buffer.from(output, "base64"));
      }
      const run = async (user: string, parameters: Record<string, string>) => {
        const url = new URL(container.getConnectionUri());
        if (user !== url.username) {
          url.username = user;
          url.password = "";
        }
        for (const [name, value] of Object.entries(parameters)) url.searchParams.set(name, value);
        const started = withLock(url.toString(), [process.execPath, "-e", "process.exit(3)"]);
        expect(await started.exit, started.output()).toBe(3);
        return started.output();
      };
      const owner = container.getUsername();
      const file = (name: string) => join(workDir, name);

      expect(await run(owner, { sslmode: "require" })).toContain("acquired");
      // Catches: a checked connection that ignores the root certificate it was given, so the lock
      // never works where the server's certificate comes from a private CA.
      expect(await run(owner, { sslmode: "verify-full", sslrootcert: file("ca.crt") })).toContain(
        "acquired"
      );
      // Catches: a start that hangs or fails on a certificate the lock connection rejects.
      expect(
        await run(owner, { sslmode: "verify-full", sslrootcert: file("other.crt") })
      ).toContain("without the lock");
      // Catches: the client certificate left out, so a server that requires one refuses the lock
      // connection at every start.
      expect(
        await run("certuser", { sslidentity: file("client.p12"), sslpassword: "p12-password" })
      ).toContain("acquired");
      // Catches: the process ending inside the TLS setup when the certificate cannot be opened.
      const wrongPassword = await run("certuser", {
        sslidentity: file("client.p12"),
        sslpassword: "wrong",
      });
      expect(wrongPassword).toContain("sslidentity");
      expect(wrongPassword).toContain("without the lock");
    } finally {
      await container.stop();
    }
  });
});

// The lock connection as a pooler in transaction mode serves it: every statement is answered by
// the backend `route` picks, the way Postgres would answer it there. A real pooler is not part of
// the test containers; the script's statements are matched by the functions they call.
function pooledConnection(route: () => number) {
  const holders = new Set<number>();
  const query = async (text: string) => {
    const pid = route();
    if (text.includes("pg_try_advisory_lock")) {
      if (holders.has(pid)) return [{ pid, locked: null }];
      const locked = holders.size === 0;
      if (locked) holders.add(pid);
      return [{ pid, locked }];
    }
    if (text.includes("pg_advisory_unlock")) return holders.delete(pid) ? [{ unlocked: true }] : [];
    if (text.includes("AS held")) return [{ pid, held: holders.has(pid) }];
    if (text.includes("pg_stat_activity")) {
      return [...holders].slice(0, 1).map((holder) => ({ pid: holder, client: null, seconds: 1 }));
    }
    return text.includes("pg_backend_pid") ? [{ pid }] : [];
  };
  const connection = { pid: 1, closesSeen: 0, query, end: async () => {}, closes: () => 0 };
  return { connection, holders };
}

describe("migration-lock.mjs through a pooler in transaction mode", () => {
  let printed: string[];

  beforeEach(() => {
    printed = [];
    for (const method of ["log", "error"] as const) {
      vi.spyOn(console, method).mockImplementation((line) => void printed.push(String(line)));
    }
  });

  afterEach(() => vi.restoreAllMocks());

  // Runs the script's lock logic on `connection`. A second connection gets backend `secondPid`.
  async function underLock(connection: object, secondPid: number, run = async () => 3) {
    const { underLock: lock } = await import(lockScript);
    const second = { query: async () => [{ pid: secondPid }], end: async () => {} };
    let runs = 0;
    const code = await lock(connection, {
      name: "DIRECT_URL",
      probe: () => second,
      run: () => (runs++, run()),
    });
    // The command runs once, whatever happened to the lock.
    expect({ code, runs }).toEqual({ code: 3, runs: 1 });
    return printed.join("\n");
  }

  const POOLER_WARNING =
    "DIRECT_URL goes through a connection pooler in transaction mode (%s), which cannot hold the migration lock. " +
    "Running the migrations without the lock; containers that start at the same moment are not serialized. " +
    "To fix this, point DIRECT_URL at a direct PostgreSQL connection (or a pooler in session mode), " +
    "or run the migrations as a single job (./scripts/migrate.sh) and set the SKIP_*_MIGRATIONS variables on the webapp containers.";

  it("gives the lock back when it was taken on another backend", async () => {
    // The first four statements stay on backend 1, the take lands on backend 2, and after that
    // every third statement reaches backend 2 again.
    let statement = 0;
    const { connection, holders } = pooledConnection(() =>
      statement++ >= 4 && statement % 3 === 2 ? 2 : 1
    );

    const output = await underLock(connection, 7);

    // Catches: the lock left on a pooled backend, where every later start waits for it.
    expect(holders.size).toBe(0);
    expect(output).toContain(
      POOLER_WARNING.replace(
        "%s",
        "statements on one connection reached more than one Postgres backend"
      )
    );
    expect(output).not.toContain("acquired");
  });

  it("does not report the lock when its backend does not hold it", async () => {
    const { connection, holders } = pooledConnection(() => 1);
    const query = connection.query;
    // Another client of the pooler, served by the same backend, releases the lock right after
    // this connection took it.
    connection.query = async (text: string) => {
      const rows = await query(text);
      if (text.includes("pg_try_advisory_lock")) holders.clear();
      return rows;
    };

    const output = await underLock(connection, 7);

    // Catches: "acquired" in the log of a container that holds nothing.
    expect(output).toContain(
      POOLER_WARNING.replace("%s", "Postgres backend 1 does not hold the lock this connection took")
    );
    expect(output).not.toContain("acquired");
  });

  it("releases on the backend that has the lock when the first release misses it", async () => {
    let elsewhere = 0;
    const { connection, holders } = pooledConnection(() => (elsewhere-- > 0 ? 2 : 1));

    // The statement that follows the command, the release, reaches backend 2.
    const output = await underLock(connection, 7, async () => {
      elsewhere = 1;
      return 3;
    });

    expect(output).toContain("acquired");
    // Catches: "released" in the log while the lock stays on the backend that took it.
    expect(holders.size).toBe(0);
    expect(output).not.toContain("released");
    expect(output).toContain("the lock was not on the backend that was asked to release it");
  });

  it("takes no lock when a second connection is given the same backend", async () => {
    const { connection, holders } = pooledConnection(() => 1);

    const output = await underLock(connection, 1);

    // Catches: a pooler with no other client looking like a direct connection, so the lock is
    // taken on a backend the next client shares.
    expect(holders.size).toBe(0);
    expect(output).toContain(
      POOLER_WARNING.replace("%s", "two connections reached the same Postgres backend")
    );
  });
});

describe("migrate.sh", () => {
  // The script finds everything relative to itself, the way the image lays it out: scripts/ next
  // to internal-packages/. The packages are the repository's own, so the migrators are real.
  function imageLayout() {
    const root = join(workDir, "image");
    if (!existsSync(root)) {
      mkdirSync(join(root, "scripts"), { recursive: true });
      for (const file of [
        "migrate.sh",
        "migration-lock.mjs",
        "runOpsShardDsns.mjs",
        "distrust-cas.cjs",
      ]) {
        cpSync(join(repoRoot, "docker/scripts", file), join(root, "scripts", file));
      }
      symlinkSync(join(repoRoot, "internal-packages"), join(root, "internal-packages"));
    }
    return join(root, "scripts/migrate.sh");
  }

  const migrate = (args: string[], env: Record<string, string>) =>
    start("sh", [imageLayout(), ...args], env);

  const agentMigrations = readdirSync(
    join(repoRoot, "internal-packages/dashboard-agent-db/drizzle")
  ).filter((file) => file.endsWith(".sql")).length;

  postgresTest(
    "containers that start together migrate one after another",
    async ({ postgresContainer, prisma }) => {
      const url = postgresContainer.getConnectionUri();
      // The dashboard agent's migrations are the step that runs here: its migrator takes no lock
      // of its own, and the Postgres step would need the full migration history.
      const env = { DATABASE_URL: url, DIRECT_URL: url, SKIP_POSTGRES_MIGRATIONS: "1" };

      const containers = [migrate([], env), migrate([], env), migrate([], env)];

      // Catches: containers running the same migrations at once and exiting on duplicate objects.
      for (const container of containers) {
        expect(await container.exit, container.output()).toBe(0);
        expect(container.output()).toContain("[migration-lock] acquired");
        expect(container.output()).toContain("Dashboard agent migrations done");
      }
      const [{ count }] = await prisma.$queryRawUnsafe<{ count: number }[]>(
        `SELECT count(*)::int AS count FROM drizzle."__dashboard_agent_migrations"`
      );
      expect(count).toBe(agentMigrations);
    }
  );

  postgresTest(
    "one package takes the lock to migrate and not to report status",
    async ({ postgresContainer }) => {
      const url = postgresContainer.getConnectionUri();
      const env = { DATABASE_URL: url, DIRECT_URL: url };

      const deploy = migrate(["@internal/dashboard-agent-db", "deploy"], env);
      expect(await deploy.exit, deploy.output()).toBe(0);
      // Catches: a migration job that runs one package's command next to starting containers
      // without waiting for them.
      expect(deploy.output()).toContain("[migration-lock] acquired");

      const status = migrate(["@internal/dashboard-agent-db", "status"], env);
      expect(await status.exit, status.output()).toBe(0);
      expect(status.output()).not.toContain("[migration-lock]");
    }
  );

  postgresTest(
    "a stop ends one package's migration at once, and a whole run finishes its step",
    async ({ postgresContainer, prisma }) => {
      const url = postgresContainer.getConnectionUri();
      const env = { DATABASE_URL: url, DIRECT_URL: url, SKIP_POSTGRES_MIGRATIONS: "1" };
      // The test Postgres server holds other tests' databases too, and pg_locks lists them all.
      const thisDatabase = `database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
      const waiting = async () => {
        const [{ count }] = await prisma.$queryRawUnsafe<{ count: number }[]>(
          `SELECT count(*)::int AS count FROM pg_locks WHERE NOT granted AND ${thisDatabase}`
        );
        return count;
      };
      const lockHeld = async () => {
        const [{ count }] = await prisma.$queryRawUnsafe<{ count: number }[]>(
          `SELECT count(*)::int AS count FROM pg_locks
            WHERE locktype = 'advisory' AND objid = 1953655143 AND ${thisDatabase}`
        );
        return count > 0;
      };
      // Starts a migration and returns once it is stuck in the database.
      const stuck = async (args: string[]) => {
        const before = await waiting();
        const run = migrate(args, env);
        const deadline = Date.now() + 30_000;
        while ((await waiting()) <= before) {
          if (Date.now() > deadline)
            throw new Error(`the migration never blocked: ${run.output()}`);
          await new Promise((done) => setTimeout(done, 50));
        }
        return run;
      };

      const created = migrate(["@internal/dashboard-agent-db", "deploy"], env);
      expect(await created.exit, created.output()).toBe(0);

      // A slow migration: the dashboard agent's migrator reads its journal table first, and this
      // transaction keeps the table locked until `release` is called.
      let locked = () => {};
      let release = () => {};
      const tableLocked = new Promise<void>((done) => (locked = done));
      const released = new Promise<void>((done) => (release = done));
      const blocker = prisma.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(
            `LOCK TABLE drizzle."__dashboard_agent_migrations" IN ACCESS EXCLUSIVE MODE`
          );
          locked();
          await released;
        },
        { timeout: 80_000, maxWait: 30_000 }
      );
      try {
        await tableLocked;

        // Catches: a caller's time limit on one package's command (`timeout 600 pnpm ...`) that
        // no longer ends the command, or ends it and leaves the migration lock behind.
        const one = await stuck(["@internal/dashboard-agent-db", "deploy"]);
        const stopped = Date.now();
        one.child.kill("SIGTERM");
        expect(await one.exit, one.output()).toBe(143);
        expect(Date.now() - stopped).toBeLessThan(5_000);
        expect(one.output()).not.toContain("finishing the current step");
        expect(await lockHeld()).toBe(false);

        // Catches: a container's stop signal cutting off the startup migrations half way.
        const all = await stuck([]);
        all.child.kill("SIGTERM");
        await until(
          () => all.output().includes("finishing the current step first"),
          "the log line"
        );
        await new Promise((done) => setTimeout(done, 1_000));
        expect(all.child.exitCode).toBeNull();
        expect(await lockHeld()).toBe(true);

        release();
        await blocker;
        expect(await all.exit, all.output()).toBe(0);
        expect(all.output()).toContain("Dashboard agent migrations done");
      } finally {
        release();
        await blocker.catch(() => {});
      }
    }
  );

  it("opens no connection when every step is skipped", async () => {
    // Catches: a container whose migrations run elsewhere connecting for the lock at every start.
    // Nothing listens on this address, so any attempt would show up in the output.
    const unreachable = "postgresql://postgres:postgres@127.0.0.1:1/main";
    const run = migrate([], {
      DATABASE_URL: unreachable,
      DIRECT_URL: unreachable,
      RUN_OPS_DATABASE_URL: unreachable,
      RUN_OPS_LEGACY_DIRECT_URL: unreachable,
      RUN_OPS_SHARDS: "[]",
      RUN_ARCHIVE_DATABASE_URL: unreachable,
      CLICKHOUSE_URL: "http://127.0.0.1:1",
      SKIP_POSTGRES_MIGRATIONS: "1",
      SKIP_RUN_OPS_MIGRATIONS: "1",
      SKIP_RUN_OPS_LEGACY_MIGRATIONS: "1",
      SKIP_RUN_OPS_SHARD_MIGRATIONS: "1",
      SKIP_DASHBOARD_AGENT_MIGRATIONS: "1",
      SKIP_CLICKHOUSE_MIGRATIONS: "1",
    });

    expect(await run.exit, run.output()).toBe(0);
    expect(run.output()).not.toContain("[migration-lock]");
    expect(run.output()).toContain("SKIP_POSTGRES_MIGRATIONS=1, skipping Postgres migrations.");
  });

  it("rejects a package it does not know before taking the lock", async () => {
    const run = migrate(["@trigger.dev/unknown", "deploy"], {});

    expect(await run.exit).toBe(2);
    expect(run.output()).not.toContain("[migration-lock]");
  });
});
