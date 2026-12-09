// Bundled services: PostgreSQL 18 (@embedded-postgres/linux-x64) and Valkey 9 (Redis), as child processes of the
// backend, on AF_UNIX sockets only (no TCP), with their data in the app's data directory.
//
// The same interface as the Misskey app's src/backend/services.ts (startServices → { pgSocketDir, pgPort,
// redisSocket, stop }); written here first, while that one was not yet committed. App-specific choices are options:
// the superuser, the database, its extensions, where the `pg` client is resolved from.
//
// One backend owns the services of a data directory at a time, recorded in <dataDir>/services.lock:
//   - lock held by a live other backend (an earlier one still shutting down, or a second one started next to it):
//     wait up to ownerWaitMs for it to exit and take over; if it is still there then, reuse its services (stop() of
//     the reusing backend leaves them alone).
//   - lock held by a dead backend (SIGKILLed): its PostgreSQL / Valkey may have survived it. They are stopped first
//     (PostgreSQL with SIGINT, fast shutdown: committed data is safe), then started again here.
// PostgreSQL also refuses a second postmaster on the same data directory by itself (postmaster.pid).
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createConnection } from 'node:net';
import { join } from 'node:path';

export interface ServicesOptions {
  dataDir: string; // PostgreSQL in <dataDir>/pg, Valkey in <dataDir>/valkey, the lock in <dataDir>/services.lock
  socketDir: string; // where both sockets go ($ACDE_APP_SOCKETS)
  pgBin: string; // directory holding initdb and postgres
  valkeyBin: string; // the valkey-server binary
  pgUser: string; // superuser created by initdb (trust auth: only reachable through the 0700 socket)
  pgDatabase: string; // created if missing
  pgExtensions?: string[]; // CREATE EXTENSION IF NOT EXISTS in pgDatabase
  requireFrom: string; // a file path `pg` (node-postgres) is resolved from (createRequire)
  ownerWaitMs?: number; // how long to wait for another live owner of the data dir (default 4000)
  log?: (line: string) => void;
}

export interface Services {
  pgSocketDir: string;
  pgPort: 5432;
  redisSocket: string;
  reused: boolean; // the services of another live backend, left running by stop()
  stop(): Promise<void>;
}

interface Lock {
  pid: number;
  pgSocketDir: string;
  redisSocket: string;
}

const PG_PORT = 5432;
const START_TIMEOUT_MS = 30_000;
const STOP_TIMEOUT_MS = 2000;

export function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function cmdline(pid: number): string {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ');
  } catch {
    return '';
  }
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function waitGone(pid: number, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!isAlive(pid)) return true;
    await sleep(25);
  }
  return !isAlive(pid);
}

function readLock(file: string): Lock | undefined {
  try {
    const v = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof v?.pid === 'number') return v as Lock;
  } catch {
    // missing or damaged: nobody owns it
  }
  return undefined;
}

function writeLock(file: string, lock: Lock) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(lock)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

// A process recorded in a pid file that survived its backend: stop it if it really is the program named (pids get
// reused), with `signal`, then SIGKILL if it is still there after graceMs.
async function stopLeftover(pid: number, program: string, signal: NodeJS.Signals, graceMs: number,
  log: (line: string) => void) {
  if (!isAlive(pid) || !cmdline(pid).includes(program)) return;
  log(`[services] stopping a ${program} (pid ${pid}) left over from an earlier backend`);
  try {
    process.kill(pid, signal);
  } catch {
    return;
  }
  if (await waitGone(pid, graceMs)) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // gone
  }
  await waitGone(pid, 1000);
}

function pidFromFile(file: string): number {
  try {
    return Number.parseInt(readFileSync(file, 'utf8').split('\n')[0], 10);
  } catch {
    return 0;
  }
}

// Child output goes to the backend's log, line by line, with a prefix.
function pipeLog(child: ChildProcess, prefix: string, log: (line: string) => void) {
  for (const stream of [child.stdout, child.stderr]) {
    let rest = '';
    stream?.setEncoding('utf8');
    stream?.on('data', (chunk: string) => {
      const lines = (rest + chunk).split('\n');
      rest = lines.pop() ?? '';
      for (const line of lines) if (line.trim()) log(`${prefix} ${line}`);
    });
  }
}

function run(cmd: string, args: string[], prefix: string, log: (line: string) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    pipeLog(child, prefix, log);
    child.on('error', reject);
    child.on('exit', code => (code === 0 ? resolve() : reject(new Error(`${cmd} exited with ${code}`))));
  });
}

function exited(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise(resolve => child.once('exit', () => resolve()));
}

async function stopChild(child: ChildProcess | undefined, signal: NodeJS.Signals, ms: number) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill(signal);
  const done = await Promise.race([exited(child).then(() => true), sleep(ms).then(() => false)]);
  if (!done) {
    child.kill('SIGKILL');
    await Promise.race([exited(child), sleep(500)]);
  }
}

// Valkey answers PING on its socket.
function pingValkey(socket: string): Promise<boolean> {
  return new Promise(resolve => {
    const conn = createConnection(socket);
    let answer = '';
    const done = (ok: boolean) => {
      conn.destroy();
      resolve(ok);
    };
    conn.setTimeout(1000, () => done(false));
    conn.on('error', () => done(false));
    conn.on('connect', () => conn.write('PING\r\n'));
    conn.on('data', d => {
      answer += d.toString();
      if (answer.includes('\r\n')) done(answer.startsWith('+PONG'));
    });
  });
}

type PgClient = { connect(): Promise<void>; query(sql: string, values?: unknown[]): Promise<{ rows: unknown[] }>; end(): Promise<void> };
type PgModule = { Client: new (config: Record<string, unknown>) => PgClient };

async function pgQuery(pg: PgModule, o: { host: string; user: string; database: string }, queries: (c: PgClient) => Promise<void>) {
  const client = new pg.Client({ host: o.host, port: PG_PORT, user: o.user, database: o.database });
  await client.connect();
  try {
    await queries(client);
  } finally {
    await client.end().catch(() => {});
  }
}

async function until<T>(what: string, ms: number, attempt: () => Promise<T | undefined>, failed?: () => string | undefined): Promise<T> {
  const end = Date.now() + ms;
  let last: unknown;
  while (Date.now() < end) {
    const reason = failed?.();
    if (reason) throw new Error(`${what}: ${reason}`);
    try {
      const v = await attempt();
      if (v !== undefined) return v;
    } catch (error) {
      last = error;
    }
    await sleep(100);
  }
  throw new Error(`${what}: not ready after ${ms} ms${last ? ` (${last instanceof Error ? last.message : last})` : ''}`);
}

export async function startServices(opts: ServicesOptions): Promise<Services> {
  const log = opts.log ?? (line => console.log(line));
  const pg = createRequire(opts.requireFrom)('pg') as PgModule;
  const lockFile = join(opts.dataDir, 'services.lock');
  const pgData = join(opts.dataDir, 'pg');
  const valkeyDir = join(opts.dataDir, 'valkey');
  const valkeyPidFile = join(valkeyDir, 'valkey.pid');
  const redisSocket = join(opts.socketDir, 'redis.sock');
  mkdirSync(opts.dataDir, { recursive: true });
  mkdirSync(opts.socketDir, { recursive: true, mode: 0o700 });

  // 1. Another backend owns the data dir?
  const owner = readLock(lockFile);
  if (owner && owner.pid !== process.pid && isAlive(owner.pid)) {
    log(`[services] backend ${owner.pid} still owns ${opts.dataDir}; waiting for it`);
    if (!(await waitGone(owner.pid, opts.ownerWaitMs ?? 4000))) {
      const pgUp = await pgQuery(pg, { host: owner.pgSocketDir, user: opts.pgUser, database: opts.pgDatabase },
        async c => { await c.query('SELECT 1'); }).then(() => true, () => false);
      if (pgUp && await pingValkey(owner.redisSocket)) {
        log(`[services] reusing the PostgreSQL and Valkey of backend ${owner.pid}`);
        return { pgSocketDir: owner.pgSocketDir, pgPort: PG_PORT, redisSocket: owner.redisSocket, reused: true,
          stop: async () => {} };
      }
      throw new Error(`backend ${owner.pid} holds ${lockFile} but its services do not answer`);
    }
  }

  // 2. Leftovers of a backend that died without stopping its services.
  await stopLeftover(pidFromFile(join(pgData, 'postmaster.pid')), 'postgres', 'SIGINT', 5000, log);
  await stopLeftover(pidFromFile(valkeyPidFile), 'valkey-server', 'SIGTERM', 3000, log);
  writeLock(lockFile, { pid: process.pid, pgSocketDir: opts.socketDir, redisSocket });

  let postgres: ChildProcess | undefined;
  let valkey: ChildProcess | undefined;
  // A backend that exits without stop() (process.exit on a fatal error) still asks its services to shut down.
  const onExit = () => {
    for (const [child, signal] of [[postgres, 'SIGINT'], [valkey, 'SIGTERM']] as const) {
      if (child && child.exitCode === null && child.signalCode === null) child.kill(signal);
    }
  };
  process.once('exit', onExit);
  const stop = async () => {
    process.removeListener('exit', onExit);
    await Promise.all([stopChild(postgres, 'SIGINT', STOP_TIMEOUT_MS), stopChild(valkey, 'SIGTERM', STOP_TIMEOUT_MS)]);
    if (readLock(lockFile)?.pid === process.pid) rmSync(lockFile, { force: true });
  };

  try {
    // 3. PostgreSQL: initdb once (into a temporary directory, renamed when complete), then start it.
    if (!existsSync(join(pgData, 'PG_VERSION'))) {
      const tmp = `${pgData}.init`;
      rmSync(tmp, { recursive: true, force: true });
      log('[services] creating the PostgreSQL cluster');
      await run(join(opts.pgBin, 'initdb'),
        ['-D', tmp, '-U', opts.pgUser, '--auth=trust', '-E', 'UTF8', '--locale=C.UTF-8'], '[initdb]', () => {});
      rmSync(pgData, { recursive: true, force: true });
      renameSync(tmp, pgData);
    }
    rmSync(join(pgData, 'postmaster.pid'), { force: true }); // stale: its postmaster is gone (checked above)
    postgres = spawn(join(opts.pgBin, 'postgres'), [
      '-D', pgData, '-k', opts.socketDir, '-p', String(PG_PORT),
      '-c', "listen_addresses=", '-c', 'unix_socket_permissions=0700',
      '-c', 'logging_collector=off', '-c', 'log_min_messages=warning',
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    pipeLog(postgres, '[postgres]', log);
    const pgChild = postgres;
    const pgExit = () => (pgChild.exitCode !== null || pgChild.signalCode !== null
      ? `postgres exited (${pgChild.exitCode ?? pgChild.signalCode})` : undefined);
    await until('PostgreSQL', START_TIMEOUT_MS, () =>
      pgQuery(pg, { host: opts.socketDir, user: opts.pgUser, database: 'postgres' }, async c => {
        const { rows } = await c.query('SELECT 1 FROM pg_database WHERE datname = $1', [opts.pgDatabase]);
        if (rows.length === 0) {
          log(`[services] creating database ${opts.pgDatabase}`);
          await c.query(`CREATE DATABASE "${opts.pgDatabase.replaceAll('"', '""')}" ENCODING 'UTF8'`);
        }
      }).then(() => true), pgExit);
    if (opts.pgExtensions?.length) {
      await pgQuery(pg, { host: opts.socketDir, user: opts.pgUser, database: opts.pgDatabase }, async c => {
        for (const ext of opts.pgExtensions ?? []) await c.query(`CREATE EXTENSION IF NOT EXISTS "${ext.replaceAll('"', '""')}"`);
      });
    }

    // 4. Valkey: no TCP (--port 0), append-only file for the job queues. In a process group of its own: the runtime
    // stops a backend by signalling its whole group, and Valkey would quit on that SIGTERM at once, under the app's
    // own shutdown (BullMQ's last writes then fail with EPIPE). PostgreSQL stays in the group: SIGTERM is its smart
    // shutdown, which waits for the app to disconnect. A Valkey left behind by a SIGKILLed backend is stopped at the
    // next start (pid file), or by the exit handler below when the backend exits on its own.
    mkdirSync(valkeyDir, { recursive: true });
    valkey = spawn(opts.valkeyBin, [
      '--port', '0', '--unixsocket', redisSocket, '--unixsocketperm', '700',
      '--dir', valkeyDir, '--pidfile', valkeyPidFile, '--daemonize', 'no',
      '--appendonly', 'yes', '--save', '', '--loglevel', 'warning',
    ], { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    pipeLog(valkey, '[valkey]', log);
    const vkChild = valkey;
    await until('Valkey', START_TIMEOUT_MS, async () => ((await pingValkey(redisSocket)) ? true : undefined),
      () => (vkChild.exitCode !== null || vkChild.signalCode !== null
        ? `valkey-server exited (${vkChild.exitCode ?? vkChild.signalCode})` : undefined));
  } catch (error) {
    await stop();
    throw error;
  }

  log(`[services] PostgreSQL and Valkey ready in ${opts.socketDir}`);
  return { pgSocketDir: opts.socketDir, pgPort: PG_PORT, redisSocket, reused: false, stop };
}
