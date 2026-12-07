// Runs a command while holding the migration lock, so that containers which start together run
// their database migrations one after another and not at the same time.
//
// Usage: node scripts/migration-lock.mjs --url-from <ENV_NAME>[,<ENV_NAME>...] [--finish-step] -- <command> [args...]
//
// scripts/migrate.sh is the only caller. The lock is one session-level Postgres advisory lock,
// held on a connection of its own for as long as the command runs. Every caller asks the same
// database first, so the lock covers whatever the command does, on any database (the other
// Postgres databases and ClickHouse included).
//
// Waiting never blocks inside Postgres: it polls pg_try_advisory_lock once a second. A session that
// blocks in pg_advisory_lock counts as an open transaction, `CREATE INDEX CONCURRENTLY` waits for
// every open transaction to end, and the two would deadlock.
//
//   MIGRATION_LOCK_TIMEOUT_SECONDS   how long to wait for the lock (default 3600). When it runs
//                                    out, exit 75 without running the command.
//
// The connection string is read from the first variable named in --url-from that is set. It is
// never printed.
//
// If the lock connection cannot be opened at all, the command runs without the lock, with a
// warning. A start then behaves the way it did before the lock existed, which is better than
// refusing to start. If this process dies, Postgres ends its session and frees the lock, and the
// next waiter takes it.
//
// The same goes for a connection through a pooler in transaction mode. There every statement can
// reach a different Postgres backend, so a session lock excludes nobody and can stay behind on a
// backend that other clients use. The script checks for that itself (the connection string does
// not have to say so), gives back anything it took, warns once and runs the command without the
// lock.
//
// A stop signal (SIGTERM, SIGINT, SIGHUP) ends the wait for the lock at once: nothing is held yet.
// Once the command runs, the signal is passed on to it, and this script waits for it to end and
// releases the lock. What the command does with the signal is its own business: one package's
// migrator ends at once, so a caller's time limit on the command holds. scripts/migrate.sh running
// every step finishes the step it is in and starts no other, because a migration that is stopped
// half way stays recorded as failed; it passes --finish-step so that the log says so.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { constants } from "node:os";
import { resolve } from "node:path";
import { createSecureContext } from "node:tls";
import { fileURLToPath } from "node:url";

// "trig" as a 32-bit integer. Prisma takes its own lock (72707369) inside each `migrate deploy`;
// this one is held around all of them.
export const LOCK_KEY = 1953655143;
export const DEFAULT_TIMEOUT_SECONDS = 3600;
export const TIMEOUT_EXIT_CODE = 75;

const POLL_MS = 1000;
const PROGRESS_EVERY_MS = 30_000;
const KEEPALIVE_MS = 30_000;
const TAG = "[migration-lock]";

/** MIGRATION_LOCK_TIMEOUT_SECONDS as a number of seconds; anything unusable means the default. */
export function timeoutSeconds(value) {
  if (value === undefined || value === null || String(value).trim() === "") {
    return DEFAULT_TIMEOUT_SECONDS;
  }
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : DEFAULT_TIMEOUT_SECONDS;
}

/** The first variable in `names` that is set and not blank. */
export function firstSet(env, names) {
  return names.find((name) => typeof env[name] === "string" && env[name].trim() !== "");
}

// Prisma reads a relative certificate path from the folder of its schema. The second path is the
// same folder in a repository checkout, where this file sits one level deeper.
const CERTIFICATE_DIRECTORY =
  ["../internal-packages/database/prisma/", "../../internal-packages/database/prisma/"]
    .map((path) => fileURLToPath(new URL(path, import.meta.url)))
    .find((path) => existsSync(path)) ?? process.cwd();

function readCertificate(option, path) {
  try {
    return readFileSync(resolve(CERTIFICATE_DIRECTORY, path));
  } catch (error) {
    throw new Error(`cannot read the ${option} file: ${error.message}`);
  }
}

// TLS settings from one option's file, tried here: the client would only find out that a file or
// its password is wrong in the middle of connecting, where the error ends the process.
function tlsSettings(option, settings) {
  try {
    createSecureContext(settings);
    return settings;
  } catch (error) {
    throw new Error(`cannot use the ${option} file: ${error.message}`);
  }
}

/**
 * Connection settings for the lock session, from a Prisma-style connection string.
 *
 * Only the fields a connection needs are taken. The Postgres client would send every other query
 * parameter (`schema`, `connection_limit`, `pgbouncer`, ...) to the server as a startup setting,
 * and Postgres refuses a connection that asks for a setting it does not know.
 *
 * TLS follows what Prisma does with the same string: `sslmode=disable` is plain, the default
 * (`prefer`) uses TLS when the server offers it, `require` insists on it, and the certificate is
 * only checked with `sslaccept=strict` or a `verify-*` mode, against `sslcert` (or `sslrootcert`)
 * when that is set. `sslidentity` is a client certificate as a PKCS #12 file, opened with
 * `sslpassword`. A file that cannot be read is an error that names its option.
 *
 * `pooled` is true when the string says it goes through PgBouncer (`pgbouncer=true`, the option
 * Prisma reads).
 */
export function connectionOptions(connectionString) {
  const url = new URL(connectionString);
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
    throw new Error("not a postgresql:// connection string");
  }

  const param = (name) => url.searchParams.get(name) ?? undefined;
  const sslmode = param("sslmode") ?? "prefer";
  const verify =
    param("sslaccept") === "strict" || sslmode === "verify-ca" || sslmode === "verify-full";

  let ssl;
  if (sslmode === "disable") {
    ssl = false;
  } else {
    // Given to the client as an object, these make TLS required, which a server that asks for a
    // client certificate or a checked connection is anyway.
    const tls = {};
    const identity = param("sslidentity");
    if (identity) {
      Object.assign(
        tls,
        tlsSettings("sslidentity", {
          pfx: readCertificate("sslidentity", identity),
          passphrase: param("sslpassword"),
        })
      );
    }
    if (verify) {
      const option = param("sslcert") === undefined ? "sslrootcert" : "sslcert";
      const certificate = param(option);
      if (certificate && certificate !== "system") {
        Object.assign(tls, tlsSettings(option, { ca: readCertificate(option, certificate) }));
      }
      // verify-ca checks who signed the certificate and not the name in it.
      if (sslmode === "verify-ca") tls.checkServerIdentity = () => undefined;
      ssl = tls;
    } else if (identity) {
      ssl = { ...tls, rejectUnauthorized: false };
    } else {
      ssl = sslmode === "require" ? "require" : "prefer";
    }
  }

  // A `host` parameter (a socket directory) wins over the host in the URL, as it does in Prisma.
  const host = param("host") ?? decodeURIComponent(url.hostname.replace(/^\[|\]$/g, ""));

  return {
    host: host || undefined,
    port: url.port ? Number(url.port) : 5432,
    database: decodeURIComponent(url.pathname.slice(1)) || undefined,
    username: decodeURIComponent(url.username) || undefined,
    password: decodeURIComponent(url.password) || undefined,
    ssl,
    pooled: param("pgbouncer") === "true",
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (message) => console.log(`${TAG} ${message}`);
const warn = (message) => console.error(`${TAG} ${message}`);

// The image carries the postgres client as a dependency of the dashboard agent's migrator. The
// second path is the same package in a repository checkout, where this file sits one level deeper.
// Exported so the image build can check that the client is there (docker/Dockerfile).
export function loadPostgresClient() {
  for (const from of [
    "../internal-packages/dashboard-agent-db/",
    "../../internal-packages/dashboard-agent-db/",
  ]) {
    try {
      return createRequire(new URL(from, import.meta.url))("postgres");
    } catch {
      // try the next location
    }
  }
  throw new Error("the postgres client was not found next to this script");
}

// One connection that is used for nothing but the lock. `closes` counts how often its socket
// closed: a new backend after a close is a reconnect, a new backend without one is a pooler.
function connect({ pooled: _pooled, ...options }) {
  let closes = 0;
  const sql = loadPostgresClient()({
    ...options,
    max: 1,
    prepare: false,
    fetch_types: false,
    connect_timeout: 10,
    // The client's defaults close a connection after 30 to 60 minutes, and the lock with it.
    max_lifetime: null,
    idle_timeout: null,
    onnotice: () => {},
    onclose: () => {
      closes += 1;
    },
    connection: { application_name: "trigger-migration-lock" },
  });
  return {
    query: (text) => sql.unsafe(text),
    end: () => sql.end({ timeout: 2 }),
    closes: () => closes,
  };
}

// A server message never holds the password, but nothing printed here should depend on that.
function describe(error, options) {
  let message = error instanceof Error ? error.message : String(error);
  for (const secret of [
    options?.password,
    options?.password && encodeURIComponent(options.password),
  ]) {
    if (secret) message = message.replaceAll(secret, "***");
  }
  return error?.code ? `${message} (${error.code})` : message;
}

// Advisory locks belong to one database, so the lock lives in the database being migrated. On an
// empty server that database does not exist yet: `prisma migrate deploy` would create it. Create
// it first, the same way, so there is somewhere to take the lock. Several containers doing this at
// once is fine: all but one are told it already exists.
async function createDatabase(options) {
  if (!options.database) return;
  for (const maintenance of ["postgres", "template1"]) {
    const session = connect({ ...options, database: maintenance });
    try {
      await session.query(`CREATE DATABASE "${options.database.replaceAll('"', '""')}"`);
      log(`created database ${options.database}`);
      return;
    } catch (error) {
      // duplicate_database, the unique index on pg_database when two creates overlap, or
      // object_in_use while another CREATE DATABASE copies the template: someone else is on it.
      if (["42P04", "23505", "55006"].includes(error?.code)) return;
      warn(
        `could not create database ${options.database} from ${maintenance}: ${describe(error, options)}`
      );
    } finally {
      await session.end().catch(() => {});
    }
  }
}

let child = null;
let stopSignal = null;
let wake;
// Settles when a stop signal arrives, so a wait can end early.
const stopped = new Promise((resolve) => {
  wake = resolve;
});

// Opens the lock session. Retries a few times, and for up to 30 seconds while the database is
// being created, then gives the last error to the caller.
async function openSession(options) {
  const deadline = Date.now() + 30_000;
  for (let attempt = 1; ; attempt++) {
    const session = connect(options);
    try {
      const [{ pid }] = await session.query("SELECT pg_backend_pid() AS pid");
      return { ...session, pid, closesSeen: session.closes() };
    } catch (error) {
      await session.end().catch(() => {});
      const missing = error?.code === "3D000"; // invalid_catalog_name
      if (stopSignal || Date.now() > deadline || (!missing && attempt >= 5)) throw error;
      if (missing) await createDatabase(options);
      await sleep(missing ? 100 + Math.random() * 200 : 1000);
    }
  }
}

// The lock, as pg_locks shows it on the backend that runs the statement.
const LOCK_ON_THIS_BACKEND = `locktype = 'advisory' AND classid = 0 AND objid = ${LOCK_KEY} AND objsubid = 1
  AND granted AND pid = pg_backend_pid()
  AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`;

// `locked` is null when the backend already holds the lock, which this session never took: a
// session lock can be taken twice by its own session, so through a pooler a second container on
// the same backend would be told it has the lock too. The check and the take are one statement,
// so they run on one backend.
async function tryLock(session) {
  const [row] = await session.query(
    `SELECT pg_backend_pid() AS pid,
            CASE WHEN EXISTS (SELECT 1 FROM pg_locks WHERE ${LOCK_ON_THIS_BACKEND}) THEN NULL
                 ELSE pg_try_advisory_lock(${LOCK_KEY}) END AS locked`
  );
  return row;
}

// Unlocks on a backend that holds the lock, again in one statement, and says whether it did.
async function unlock(session) {
  const rows = await session
    .query(
      `SELECT pg_advisory_unlock(${LOCK_KEY}) AS unlocked FROM pg_locks WHERE ${LOCK_ON_THIS_BACKEND}`
    )
    .catch(() => []);
  return rows[0]?.unlocked === true;
}

// What a statement's backend says about the session: "reconnected" when the socket was closed
// and opened again (the old backend and its locks are gone), "pooled" when the backend changed
// under an open socket.
function backendChange(session, pid) {
  if (pid === session.pid) return null;
  const reconnected = session.closes() > session.closesSeen;
  session.pid = pid;
  session.closesSeen = session.closes();
  return reconnected ? "reconnected" : "pooled";
}

// Proof that this connection is one Postgres session: a few statements, each its own round trip,
// must reach the same backend, and that backend must hold the lock exactly when this session took
// it. Returns what was seen when that is not so.
async function pooledEvidence(session, holdsLock) {
  for (let trip = 0; trip < 3; trip++) {
    const [row] = await session.query(
      `SELECT pg_backend_pid() AS pid,
              EXISTS (SELECT 1 FROM pg_locks WHERE ${LOCK_ON_THIS_BACKEND}) AS held`
    );
    if (backendChange(session, row.pid) === "pooled") {
      return "statements on one connection reached more than one Postgres backend";
    }
    if (row.held !== holdsLock) {
      return holdsLock
        ? `Postgres backend ${row.pid} does not hold the lock this connection took`
        : `Postgres backend ${row.pid} holds a migration lock this connection never took`;
    }
  }
  return null;
}

// A second connection gets a backend of its own from Postgres, and from a pooler in session mode.
// A pooler in transaction mode gives it the backend the first connection is not using right now.
// Without this, a pooler with nothing else to do looks like a direct connection.
async function sharedBackendEvidence(session, probe) {
  const second = probe();
  try {
    const rows = await Promise.race([
      second.query("SELECT pg_backend_pid() AS pid"),
      sleep(3000).then(() => []),
    ]);
    if (rows[0]?.pid === session.pid) return "two connections reached the same Postgres backend";
  } catch {
    // no second connection to be had: cannot tell
  } finally {
    second.end().catch(() => {});
  }
  return null;
}

function pooledWarning(name, evidence, migrations = "Running the migrations") {
  return (
    `${name} goes through a connection pooler in transaction mode (${evidence}), which cannot hold the migration lock. ` +
    `${migrations} without the lock; containers that start at the same moment are not serialized. ` +
    "To fix this, point DIRECT_URL at a direct PostgreSQL connection (or a pooler in session mode), " +
    "or run the migrations as a single job (./scripts/migrate.sh) and set the SKIP_*_MIGRATIONS variables on the webapp containers."
  );
}

// Who holds the lock, for the log. Other roles' sessions can be hidden from this role.
async function holder(session) {
  try {
    const [row] = await session.query(
      `SELECT l.pid, host(a.client_addr) AS client,
              floor(extract(epoch FROM now() - a.backend_start))::int AS seconds
         FROM pg_locks l LEFT JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE l.locktype = 'advisory' AND l.classid = 0 AND l.objid = ${LOCK_KEY} AND l.granted
          AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
        LIMIT 1`
    );
    return row ?? null;
  } catch {
    return null;
  }
}

function describeHolder(row) {
  if (!row) return "another container";
  const where = row.client ? `${row.client}, ` : "";
  const since = row.seconds === null ? "" : `, connected ${row.seconds}s ago`;
  return `another container (${where}Postgres backend ${row.pid}${since})`;
}

// Gives back a lock that was taken through a pooler, on whichever backend has it. Each try can
// reach a different backend, and the one that has the lock is free only between other clients'
// transactions. If no try reaches it, the lock stays until the pooler closes that connection: say
// which one.
async function giveBack(session) {
  const deadline = Date.now() + 3000;
  for (;;) {
    if (await unlock(session)) return;
    const row = await holder(session);
    if (!row) return;
    if (Date.now() >= deadline) {
      warn(
        `the lock this connection took is still on Postgres backend ${row.pid}, a pooled connection it no longer reaches. ` +
          "Containers that start later wait for it until the pooler closes that connection. " +
          `If no container is migrating, free it with: SELECT pg_terminate_backend(${row.pid});`
      );
      return;
    }
    await sleep(Math.random() * 5);
  }
}

function exitCodeFor(signal) {
  return 128 + (constants.signals[signal] ?? 0);
}

function run(command) {
  // A stop that arrived before the command started: nothing has begun, so nothing is run.
  if (stopSignal) return exitCodeFor(stopSignal);
  return new Promise((resolve) => {
    child = spawn(command[0], command.slice(1), { stdio: "inherit" });
    child.on("error", (error) => {
      warn(`could not start ${command[0]}: ${error.message}`);
      resolve(127);
    });
    child.on("exit", (code, signal) => resolve(code ?? exitCodeFor(signal)));
  });
}

function stoppedWaiting() {
  log(
    `${stopSignal} received before the migrations started: nothing was migrated by this container`
  );
  return exitCodeFor(stopSignal);
}

function parseArguments(argv) {
  const separator = argv.indexOf("--");
  const command = separator === -1 ? [] : argv.slice(separator + 1);
  const before = separator === -1 ? argv : argv.slice(0, separator);
  const names = before[0] === "--url-from" && before[1] ? before[1].split(",").filter(Boolean) : [];
  const finishStep = before[2] === "--finish-step";
  if (command.length === 0 || names.length === 0 || before.length !== (finishStep ? 3 : 2)) {
    warn(
      "usage: migration-lock.mjs --url-from <ENV_NAME>[,<ENV_NAME>...] [--finish-step] -- <command> [args...]"
    );
    process.exit(2);
  }
  return { names, command, finishStep };
}

async function main() {
  const { names, command, finishStep } = parseArguments(process.argv.slice(2));

  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
    process.on(signal, () => {
      const first = stopSignal === null;
      stopSignal = signal;
      wake();
      if (!child) return;
      if (first && finishStep) {
        log(
          `${signal} received while the migrations run: finishing the current step first, because a migration that is ` +
            "stopped half way stays recorded as failed and blocks every later start (P3009). " +
            "This container exits when the step ends, or when the orchestrator's grace period runs out."
        );
      }
      child.kill(signal);
    });
  }

  const name = firstSet(process.env, names);
  if (!name) {
    log(`none of ${names.join(", ")} is set, running without the migration lock`);
    return run(command);
  }

  let options;
  let session;
  try {
    options = connectionOptions(process.env[name]);
    if (options.pooled) {
      warn(pooledWarning(name, "it has pgbouncer=true"));
      return run(command);
    }
    session = await Promise.race([
      openSession(options),
      stopped.then(() => Promise.reject(new Error("stopped"))),
    ]);
  } catch (error) {
    if (stopSignal) return stoppedWaiting();
    warn(
      `could not open the lock connection: ${describe(error, options)}. Running the migrations without the lock; ` +
        "containers that start at the same moment are not serialized."
    );
    return run(command);
  }

  return underLock(session, {
    name,
    probe: () => connect(options),
    run: () => run(command),
    describeError: (error) => describe(error, options),
  });
}

/**
 * Takes the lock on an open session, runs the command and releases the lock.
 *
 * `session` is the lock connection (`query`, `end`, `closes`, and the `pid` of its backend),
 * `probe` opens a second connection to the same place, `run` runs the command and resolves to its
 * exit code, and `name` is the variable the connection string came from, for the log.
 */
export async function underLock(session, { name, probe, run, describeError = String }) {
  // Not a session that can hold a lock: give back what was taken, say so once, go on without it.
  const withoutLock = async (evidence, taken) => {
    if (taken) await giveBack(session);
    await session.end().catch(() => {});
    warn(pooledWarning(name, evidence));
    return run();
  };

  const evidence =
    (await pooledEvidence(session, false).catch(() => null)) ??
    (await sharedBackendEvidence(session, probe));
  if (evidence) return withoutLock(evidence, false);

  // Without these, Postgres notices a holder whose host vanished only after the operating
  // system's keepalive default, which is hours. Not every server lets a session set them.
  await session
    .query(
      "SET tcp_keepalives_idle = 30; SET tcp_keepalives_interval = 10; SET tcp_keepalives_count = 3"
    )
    .catch(() => {});

  const timeout = timeoutSeconds(process.env.MIGRATION_LOCK_TIMEOUT_SECONDS);
  const started = Date.now();
  let lastProgress = 0;
  let failures = 0;
  for (;;) {
    if (stopSignal) {
      await session.end().catch(() => {});
      return stoppedWaiting();
    }
    try {
      const { pid, locked } = await tryLock(session);
      if (backendChange(session, pid) === "pooled") {
        return withoutLock(
          "statements on one connection reached more than one Postgres backend",
          locked === true
        );
      }
      if (locked === null) {
        return withoutLock(
          `Postgres backend ${pid} holds a migration lock this connection never took`,
          false
        );
      }
      if (locked) {
        const lost = await pooledEvidence(session, true).catch(() => null);
        if (lost) return withoutLock(lost, true);
        break;
      }
      failures = 0;
    } catch (error) {
      failures += 1;
      if (failures >= 10) {
        await session.end().catch(() => {});
        warn(
          `the lock connection keeps failing: ${describeError(error)}. Running the migrations without the lock; ` +
            "containers that start at the same moment are not serialized."
        );
        return run();
      }
    }
    const waited = Date.now() - started;
    if (waited >= timeout * 1000) {
      warn(
        `gave up after ${Math.round(waited / 1000)}s: the migration lock is still held by ${describeHolder(await holder(session))}. ` +
          "Either it is still migrating, or its session is stuck. Nothing was migrated by this container. " +
          "Set MIGRATION_LOCK_TIMEOUT_SECONDS to wait longer."
      );
      await session.end().catch(() => {});
      return TIMEOUT_EXIT_CODE;
    }
    if (lastProgress === 0 || Date.now() - lastProgress >= PROGRESS_EVERY_MS) {
      lastProgress = Date.now();
      log(
        `waiting ${Math.round(waited / 1000)}s: ${describeHolder(await holder(session))} holds the migration lock ` +
          `(giving up after ${timeout}s)`
      );
    }
    await Promise.race([sleep(POLL_MS), stopped]);
  }

  if (stopSignal) {
    await unlock(session);
    await session.end().catch(() => {});
    return stoppedWaiting();
  }

  log(`acquired after ${((Date.now() - started) / 1000).toFixed(1)}s`);

  // Keeps anything between here and Postgres from closing the session as idle, and notices when
  // the session was replaced: the lock went with the old one. The migration keeps running (stopping
  // it half way is worse), and the lock is taken again if nobody else has it. A backend that
  // changes without a reconnect is a pooler after all: the lock is given back.
  let checking = false;
  let held = true;
  const keepalive = setInterval(async () => {
    if (checking || !held) return;
    checking = true;
    try {
      const [{ pid }] = await session.query("SELECT pg_backend_pid() AS pid");
      const change = backendChange(session, pid);
      if (change === "pooled") {
        held = false;
        await giveBack(session);
        warn(
          pooledWarning(
            name,
            "statements on one connection reached more than one Postgres backend",
            "The migrations that are running go on"
          )
        );
      } else if (change === "reconnected") {
        held = (await tryLock(session)).locked === true;
        warn(
          held
            ? "the lock connection was lost and reopened; the migration lock was taken again"
            : "the lock connection was lost and another container now holds the migration lock; two containers may be migrating at once"
        );
      }
    } catch {
      // the next tick tries again
    } finally {
      checking = false;
    }
  }, KEEPALIVE_MS);

  const code = await run();
  clearInterval(keepalive);
  if (held) {
    if (await unlock(session)) {
      log("released");
    } else if (session.closes() > session.closesSeen) {
      warn("the lock connection was lost while the migrations ran, and the lock with it");
    } else {
      // The statement reached a backend that does not hold the lock.
      await giveBack(session);
      warn(
        pooledWarning(
          name,
          "the lock was not on the backend that was asked to release it",
          "The migrations ran"
        )
      );
    }
  }
  await session.end().catch(() => {});
  return code;
}

// `import.meta.main` is not available on every supported node, so compare argv instead.
const invokedDirectly =
  process.argv[1] !== undefined && process.argv[1].endsWith("migration-lock.mjs");

if (invokedDirectly) {
  process.exit(await main());
}
