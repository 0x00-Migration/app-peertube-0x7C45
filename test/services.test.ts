// Real PostgreSQL and Valkey from the build (scripts/postinstall.sh), in temporary directories.
import { afterAll, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pgBinDir, upstreamRoot, valkeyBin } from '../src/backend/paths';
import { isAlive, startServices, type ServicesOptions } from '../src/backend/services';

const ready = existsSync(join(pgBinDir(), 'postgres')) && existsSync(valkeyBin())
  && existsSync(join(upstreamRoot(), 'node_modules', 'pg'));
const dirs: string[] = [];
const tmp = (name: string) => {
  // short paths: a socket path must stay under 108 bytes
  const dir = mkdtempSync(join(tmpdir(), `pt-${name}-`));
  dirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function options(dataDir: string, socketDir: string, extra: Partial<ServicesOptions> = {}): ServicesOptions {
  return {
    dataDir, socketDir, pgBin: pgBinDir(), valkeyBin: valkeyBin(),
    pgUser: 'peertube', pgDatabase: 'peertube_prod', pgExtensions: ['pg_trgm', 'unaccent'],
    requireFrom: join(upstreamRoot(), 'package.json'), log: () => {}, ...extra,
  };
}

type PgClient = { connect(): Promise<void>; query(s: string): Promise<{ rows: Record<string, unknown>[] }>; end(): Promise<void> };
const pg = createRequire(join(upstreamRoot(), 'package.json'))('pg') as { Client: new (c: object) => PgClient };

async function sql(host: string, query: string) {
  const c = new pg.Client({ host, port: 5432, user: 'peertube', database: 'peertube_prod' });
  await c.connect();
  try {
    return (await c.query(query)).rows;
  } finally {
    await c.end();
  }
}

function redis(socket: string, command: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const conn = createConnection(socket);
    let out = '';
    conn.on('connect', () => conn.write(`*${command.length}\r\n${command.map(a => `$${Buffer.byteLength(a)}\r\n${a}\r\n`).join('')}`));
    conn.on('data', d => {
      out += d.toString();
      if (out.endsWith('\r\n') && !(out.startsWith('$') && out.split('\r\n').length < 3)) {
        conn.destroy();
        resolve(out);
      }
    });
    conn.on('error', reject);
  });
}

function tcpListenersOf(pids: number[]): string[] {
  const out: string[] = [];
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    const inodes = new Set(readFileSync(file, 'utf8').split('\n').slice(1)
      .map(l => l.trim().split(/\s+/)).filter(f => f[3] === '0A').map(f => f[9]));
    for (const pid of pids) {
      const fds = Bun.spawnSync(['ls', '-l', `/proc/${pid}/fd`]).stdout.toString();
      for (const m of fds.matchAll(/socket:\[(\d+)\]/g)) if (inodes.has(m[1])) out.push(`${pid}:${m[1]}`);
    }
  }
  return out;
}

const pids = (pattern: string) => Bun.spawnSync(['pgrep', '-f', pattern]).stdout.toString().split('\n').filter(Boolean).map(Number);

describe.skipIf(!ready)('bundled services', () => {
  test('starts postgres and valkey on unix sockets only, with the extensions', async () => {
    const data = tmp('d');
    const sock = tmp('s');
    const s = await startServices(options(data, sock));
    try {
      expect(s.pgSocketDir).toBe(sock);
      expect(existsSync(join(sock, '.s.PGSQL.5432'))).toBe(true);
      const ext = (await sql(sock, 'SELECT extname FROM pg_extension ORDER BY 1')).map(r => r.extname);
      expect(ext).toEqual(expect.arrayContaining(['pg_trgm', 'unaccent']));
      expect(await redis(s.redisSocket, ['PING'])).toBe('+PONG\r\n');
      expect(tcpListenersOf([...pids(data), ...pids(sock)])).toEqual([]);
    } finally {
      await s.stop();
    }
    expect(pids(data)).toEqual([]);
    expect(existsSync(join(data, 'services.lock'))).toBe(false);
  }, 60_000);

  test('second start reuses the cluster and keeps data in both services', async () => {
    const data = tmp('d');
    const sock = tmp('s');
    let s = await startServices(options(data, sock));
    await sql(sock, 'CREATE TABLE t (v text); INSERT INTO t VALUES (\'kept\')');
    await redis(s.redisSocket, ['SET', 'k', 'kept']);
    await s.stop();
    const version = readFileSync(join(data, 'pg', 'PG_VERSION'), 'utf8');
    s = await startServices(options(data, sock));
    try {
      expect(readFileSync(join(data, 'pg', 'PG_VERSION'), 'utf8')).toBe(version);
      expect(await sql(sock, 'SELECT v FROM t')).toEqual([{ v: 'kept' }]);
      expect(await redis(s.redisSocket, ['GET', 'k'])).toBe('$4\r\nkept\r\n');
    } finally {
      await s.stop();
    }
  }, 60_000);

  test('stop finishes in under 2.7 s', async () => {
    const data = tmp('d');
    const s = await startServices(options(data, tmp('s')));
    const t0 = performance.now();
    await s.stop();
    expect(performance.now() - t0).toBeLessThan(2700);
    expect(pids(data)).toEqual([]);
  }, 60_000);

  test('recovers after the previous backend was SIGKILLed', async () => {
    const data = tmp('d');
    const sock1 = tmp('s');
    // A backend in its own process that starts the services and is then killed with SIGKILL: its children survive.
    const script = `
      import { startServices } from ${JSON.stringify(join(import.meta.dir, '../src/backend/services.ts'))};
      const o = JSON.parse(process.env.SERVICES_OPTIONS);
      await startServices({ ...o, log: () => {} });
      console.log('up');
      setInterval(() => {}, 1000);`;
    const child = spawn(process.execPath, ['-e', script], {
      stdio: ['ignore', 'pipe', 'inherit'],
      env: { ...process.env, SERVICES_OPTIONS: JSON.stringify(options(data, sock1, { log: undefined })) },
    });
    await new Promise<void>(resolve => child.stdout!.on('data', d => String(d).includes('up') && resolve()));
    await sql(sock1, 'CREATE TABLE t (v text); INSERT INTO t VALUES (\'kept\')');
    child.kill('SIGKILL');
    await new Promise(r => child.once('exit', r));
    expect(isAlive(child.pid!)).toBe(false);
    expect(pids(data).length).toBeGreaterThan(0); // orphans

    const sock2 = tmp('s');
    const s = await startServices(options(data, sock2));
    try {
      expect(await sql(sock2, 'SELECT v FROM t')).toEqual([{ v: 'kept' }]);
      expect(await redis(s.redisSocket, ['PING'])).toBe('+PONG\r\n');
    } finally {
      await s.stop();
    }
    expect(pids(data)).toEqual([]);
  }, 60_000);

  test('a second backend next to a live one reuses its services', async () => {
    const data = tmp('d');
    const first = await startServices(options(data, tmp('s')));
    try {
      // The lock names a live process other than this one: the parent of the test runner stands in for it.
      const lock = JSON.parse(readFileSync(join(data, 'services.lock'), 'utf8'));
      await Bun.write(join(data, 'services.lock'), JSON.stringify({ ...lock, pid: process.ppid }));
      const second = await startServices(options(data, tmp('s'), { ownerWaitMs: 200 }));
      expect(second.reused).toBe(true);
      expect(second.pgSocketDir).toBe(first.pgSocketDir);
      await second.stop();
      expect(await redis(first.redisSocket, ['PING'])).toBe('+PONG\r\n');
    } finally {
      await first.stop();
    }
  }, 60_000);
});
