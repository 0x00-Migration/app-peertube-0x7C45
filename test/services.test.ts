// startServices with the real bundled binaries (node_modules/@embedded-postgres, vendor/valkey from bun install) in
// temporary directories. Socket directories are short paths under /tmp (AF_UNIX paths hold at most 107 bytes).
import { afterEach, describe, expect, test } from 'bun:test';
import {
	existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { dataDir, pgBinDir, upstreamRoot, valkeyBin } from '../src/backend/paths';
import { createServer } from 'node:net';
import { pgQuery, processesIn, startServices, takeLock, valkeyCommand, type Services } from '../src/backend/services';

const T = 60_000;
const fixture = resolve(import.meta.dir, 'fixtures/start-services.ts');

interface Env { data: string; sockets: string; lines: string[] }
const envs: Env[] = [];
const open: Services[] = [];
const children: Bun.Subprocess[] = [];
const dirs: string[] = [];

// A short extra socket directory, removed after the test.
function socketDir(): string {
	const dir = mkdtempSync('/tmp/mks-');
	dirs.push(dir);
	return dir;
}

function kill(pid: number, sig: NodeJS.Signals = 'SIGKILL') {
	try {
		process.kill(pid, sig);
	} catch {
		// already gone (ESRCH)
	}
}

function env(): Env {
	const e = { data: mkdtempSync(join(tmpdir(), 'mk-svc-data-')), sockets: mkdtempSync('/tmp/mks-'), lines: [] as string[] };
	envs.push(e);
	return e;
}

async function start(e: Env, sockets = e.sockets): Promise<Services> {
	const s = await startServices({
		dataDir: e.data, socketDir: sockets, pgBin: pgBinDir(), valkeyBin: valkeyBin(), pgUser: 'tester', pgDatabase: 'app',
		log: line => e.lines.push(line),
	});
	open.push(s);
	return s;
}

const pgPids = (e: Env) => processesIn(join(e.data, 'pg'), 'postgres');
const valkeyPids = (e: Env) => processesIn(join(e.data, 'valkey'), 'valkey-server');
const sql = (s: Services, ...q: string[]) => pgQuery(s.pgSocketDir, 'tester', 'app', q);

// Spawns a separate backend process; resolves to its first JSON line.
async function spawnBackend(e: Env, sockets = e.sockets) {
	const child = Bun.spawn(['bun', fixture, e.data, sockets], { stdout: 'pipe', stderr: 'inherit' });
	children.push(child);
	const reader = child.stdout.getReader();
	let text = '';
	const next = async () => {
		while (!text.includes('\n')) {
			const { value, done } = await reader.read();
			if (done) throw new Error(`backend exited: ${text}`);
			text += new TextDecoder().decode(value);
		}
		const line = text.slice(0, text.indexOf('\n'));
		text = text.slice(text.indexOf('\n') + 1);
		return JSON.parse(line);
	};
	return { child, first: await next(), next };
}

function listeningTcpInodes(): Set<string> {
	const inodes = new Set<string>();
	for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
		for (const line of readFileSync(file, 'utf8').split('\n').slice(1)) {
			const f = line.trim().split(/\s+/);
			if (f[3] === '0A') inodes.add(f[9]); // state LISTEN, inode
		}
	}
	return inodes;
}

function socketInodes(pid: number): string[] {
	const out: string[] = [];
	for (const fd of readdirSync(`/proc/${pid}/fd`)) {
		try {
			const m = /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${pid}/fd/${fd}`));
			if (m) out.push(m[1]);
		} catch {
			// closed meanwhile
		}
	}
	return out;
}

afterEach(async () => {
	for (const s of open.splice(0)) await s.stop().catch(() => {});
	for (const c of children.splice(0)) {
		c.kill('SIGTERM');
		await Promise.race([c.exited, Bun.sleep(3000)]);
		c.kill('SIGKILL');
	}
	for (const e of envs.splice(0)) {
		for (const pid of [...pgPids(e), ...valkeyPids(e)]) kill(pid);
		rmSync(e.data, { recursive: true, force: true });
		rmSync(e.sockets, { recursive: true, force: true });
	}
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('paths', () => {
	test('the bundled binaries and upstream are found in the project layout', () => {
		const root = resolve(import.meta.dir, '..');
		expect(upstreamRoot()).toBe(join(root, 'upstream'));
		expect(pgBinDir()).toBe(join(root, 'node_modules/@embedded-postgres/linux-x64/native/bin'));
		expect(valkeyBin()).toBe(join(root, 'vendor/valkey/bin/valkey-server'));
		expect(existsSync(join(pgBinDir(), 'initdb'))).toBe(true);
		expect(existsSync(valkeyBin())).toBe(true);
	});

	test('dataDir is ACDE_APP_DATA, else the working directory', () => {
		const saved = process.env.ACDE_APP_DATA;
		try {
			process.env.ACDE_APP_DATA = '/some/where';
			expect(dataDir()).toBe('/some/where');
			delete process.env.ACDE_APP_DATA;
			expect(dataDir()).toBe(process.cwd());
		} finally {
			if (saved === undefined) delete process.env.ACDE_APP_DATA;
			else process.env.ACDE_APP_DATA = saved;
		}
	});
});

describe('services', () => {
	test('starts postgres and valkey on unix sockets only', async () => {
		const e = env();
		const s = await start(e);
		expect(s.owner).toBe(true);
		expect(s.pgPort).toBe(5432);
		// In the data directory's run/: shared by every sandbox of the app on Dopame OS.
		const run = join(realpathSync(e.data), 'run');
		expect(s.pgSocketDir).toBe(run);
		expect(s.redisSocket).toBe(join(run, 'redis.sock'));
		expect(statSync(join(run, '.s.PGSQL.5432')).isSocket()).toBe(true);
		expect(await sql(s, 'SELECT current_database(), current_user')).toEqual([[['app', 'tester']]]);
		expect(await valkeyCommand(s.redisSocket, 'PING')).toBe('+PONG');
		expect(readFileSync(join(e.data, 'pg/postgresql.auto.conf'), 'utf8')).not.toContain('listen_addresses');
	}, T);

	test('refuses TCP: no listening TCP socket belongs to postgres or valkey', async () => {
		const e = env();
		await start(e);
		const pids = [...pgPids(e), ...valkeyPids(e)];
		expect(pgPids(e).length).toBeGreaterThan(0);
		expect(valkeyPids(e).length).toBe(1);
		const listening = listeningTcpInodes();
		for (const pid of pids) for (const inode of socketInodes(pid)) expect(listening.has(inode)).toBe(false);
	}, T);

	test('second start reuses the cluster (initdb once)', async () => {
		const e = env();
		const a = await start(e);
		await sql(a, 'CREATE TABLE notes (body text)', "INSERT INTO notes VALUES ('kept')");
		await a.stop();
		expect(pgPids(e)).toEqual([]);
		const b = await start(e);
		expect(await sql(b, 'SELECT body FROM notes')).toEqual([[['kept']]]);
		expect(e.lines.filter(l => l.includes('initdb'))).toHaveLength(1);
		expect(e.lines.filter(l => l.includes('creating database'))).toHaveLength(1);
		expect(readdirSync(e.data).sort()).toEqual(['pg', 'run', 'services.lock', 'valkey']);
	}, T);

	test('valkey keeps data across restart', async () => {
		const e = env();
		const a = await start(e);
		expect(await valkeyCommand(a.redisSocket, 'SET greeting hello')).toBe('+OK');
		await a.stop();
		const b = await start(e);
		expect(await valkeyCommand(b.redisSocket, 'GET greeting')).toBe('$5');
	}, T);

	test('stop finishes in under 2.7 s and leaves no processes', async () => {
		const e = env();
		const s = await start(e);
		await sql(s, 'CREATE TABLE t (n int)', 'INSERT INTO t SELECT generate_series(1, 100000)');
		const t0 = performance.now();
		await s.stop();
		expect(performance.now() - t0).toBeLessThan(2700);
		expect([...pgPids(e), ...valkeyPids(e)]).toEqual([]);
		expect(existsSync(join(e.data, 'pg/postmaster.pid'))).toBe(false);
	}, T);

	test('recovers after the previous backend was SIGKILLed while its services kept running', async () => {
		const e = env();
		const { child, first } = await spawnBackend(e, socketDir());
		expect(first.owner).toBe(true);
		await pgQuery(first.pgSocketDir, 'tester', 'app', ['CREATE TABLE notes (body text)', "INSERT INTO notes VALUES ('before')"]);
		await valkeyCommand(first.redisSocket, 'SET k v');
		const orphans = [...pgPids(e), ...valkeyPids(e)];
		child.kill('SIGKILL'); // the backend only: postgres and valkey live on as orphans
		await child.exited;
		expect(orphans.every(pid => { try { process.kill(pid, 0); return true; } catch { return false; } })).toBe(true);
		const s = await start(e);
		expect(s.owner).toBe(true);
		expect(e.lines.some(l => l.includes('ending processes left by an earlier backend'))).toBe(true);
		for (const pid of orphans) expect(pgPids(e).includes(pid) || valkeyPids(e).includes(pid)).toBe(false);
		expect(await sql(s, 'SELECT body FROM notes')).toEqual([[['before']]]);
		expect(await valkeyCommand(s.redisSocket, 'GET k')).toBe('$1');
	}, T);

	test('recovers after the backend and its services were all SIGKILLed (stale postmaster.pid)', async () => {
		const e = env();
		const a = await start(e);
		await sql(a, 'CREATE TABLE notes (body text)', "INSERT INTO notes VALUES ('before')");
		for (const pid of [...pgPids(e), ...valkeyPids(e)]) kill(pid);
		open.splice(0); // that backend is "dead": its stop() is not called
		await a.stop(); // (only frees the lock name this test process holds; the children are gone already)
		expect(existsSync(join(e.data, 'pg/postmaster.pid'))).toBe(true);
		const b = await start(e);
		expect(await sql(b, 'SELECT body FROM notes')).toEqual([[['before']]]);
	}, T);

	test('a stale postmaster.pid naming a live unrelated process does not block the start', async () => {
		const e = env();
		await (await start(e)).stop();
		const sleeper = Bun.spawn(['sleep', '30']);
		children.push(sleeper);
		const pidFile = join(e.data, 'pg/postmaster.pid');
		writeFileSync(pidFile, `${sleeper.pid}\n${join(e.data, 'pg')}\n0\n5432\n${e.sockets}\n\n0 0\nready\n`);
		const s = await start(e);
		expect(await valkeyCommand(s.redisSocket, 'PING')).toBe('+PONG');
		expect(sleeper.killed).toBe(false);
		expect(e.lines.some(l => l.includes('stale postmaster.pid'))).toBe(true);
	}, T);

	test('a second backend on the same data dir reuses the services, and learns when they are lost', async () => {
		const e = env();
		const owner = await spawnBackend(e);
		expect(owner.first.owner).toBe(true);
		const other = env(); // only for its socket dir: the reuser must not use it
		const s = await startServices({
			dataDir: e.data, socketDir: other.sockets, pgBin: pgBinDir(), valkeyBin: valkeyBin(), pgUser: 'tester', pgDatabase: 'app',
			log: line => e.lines.push(line),
		});
		expect(s.owner).toBe(false);
		expect(s.pgSocketDir).toBe(join(realpathSync(e.data), 'run'));
		expect(s.redisSocket).toBe(join(realpathSync(e.data), 'run', 'redis.sock'));
		expect(existsSync(join(other.sockets, 'redis.sock'))).toBe(false);
		expect(existsSync(join(e.sockets, 'redis.sock'))).toBe(false);
		expect(pgPids(e).length).toBeGreaterThan(0);
		expect(valkeyPids(e)).toHaveLength(1); // not started twice
		// The reuser's stop leaves the owner's services running.
		await s.stop();
		expect(await valkeyCommand(s.redisSocket, 'PING')).toBe('+PONG');
		// A reuser learns when the owner goes away.
		const s2 = await start({ ...e, sockets: other.sockets });
		expect(s2.owner).toBe(false);
		owner.child.kill('SIGTERM');
		expect(await Promise.race([s2.lost, Bun.sleep(5000).then(() => 'timeout')])).toContain('stopped');
		await owner.child.exited;
		expect([...pgPids(e), ...valkeyPids(e)]).toEqual([]);
		// Started again, it becomes the owner.
		const s3 = await start({ ...e, sockets: other.sockets });
		expect(s3.owner).toBe(true);
	}, T);

	test('two backends starting at once on a fresh data dir: one owner, one reuser, one initdb', async () => {
		const e = env();
		const other = socketDir();
		const [a, b] = await Promise.all([spawnBackend(e), spawnBackend(e, other)]);
		expect([a.first.owner, b.first.owner].sort()).toEqual([false, true]);
		expect(a.first.redisSocket).toBe(b.first.redisSocket);
		expect(valkeyPids(e)).toHaveLength(1);
		const owner = a.first.owner ? a : b;
		const reuser = a.first.owner ? b : a;
		owner.child.kill('SIGTERM');
		expect((await reuser.next()).lost).toContain('stopped');
	}, T);

	test('committed writes survive SIGKILL of the backend, postgres and valkey', async () => {
		const e = env();
		const { child, first } = await spawnBackend(e);
		await pgQuery(first.pgSocketDir, 'tester', 'app', ['CREATE TABLE notes (body text)', "INSERT INTO notes VALUES ('kept')"]);
		expect(await valkeyCommand(first.redisSocket, 'SET greeting hello')).toBe('+OK');
		for (const pid of [child.pid, ...valkeyPids(e), ...pgPids(e)]) kill(pid);
		await child.exited;
		const s = await start(e, socketDir());
		expect(await sql(s, 'SELECT body FROM notes')).toEqual([[['kept']]]);
		expect(await valkeyCommand(s.redisSocket, 'GET greeting')).toBe('$5');
	}, T);

	test('stop is done within 1.6 s even when a service ignores its stop signal', async () => {
		const e = env();
		const s = await start(e);
		for (const pid of valkeyPids(e)) process.kill(pid, 'SIGSTOP'); // SIGTERM stays pending; SIGKILL still works
		const t0 = performance.now();
		await s.stop();
		expect(performance.now() - t0).toBeLessThan(1600);
		expect([...pgPids(e), ...valkeyPids(e)]).toEqual([]);
	}, T);

	test('when a service of the owner dies, reusers lose it too', async () => {
		const e = env();
		const owner = await spawnBackend(e);
		const s = await start(e, socketDir());
		expect(s.owner).toBe(false);
		for (const pid of valkeyPids(e)) kill(pid);
		expect(await Promise.race([s.lost, Bun.sleep(5000).then(() => 'timeout')])).toContain('stopped');
		expect((await owner.next()).lost).toContain('valkey exited');
	}, T);

	test('an owner that stops right after answering ready: the next backend becomes the owner', async () => {
		const e = env();
		// A stand-in owner: holds the lock, answers ready with sockets that do not exist, then gives up the lock.
		const lock = await takeLock(e.data);
		expect(lock).not.toBeNull();
		mkdirSync(join(e.data, 'run'));
		const fake = createServer(socket => {
			socket.end(`${JSON.stringify({ state: 'ready', pgSocketDir: '/nonexistent', redisSocket: '/nonexistent/r.sock', pid: 1 })}\n`);
			fake.close();
			lock!.release();
		});
		await new Promise<void>(r => fake.listen(join(e.data, 'run', 'owner.sock'), r));
		const s = await start(e);
		expect(s.owner).toBe(true);
		expect(await valkeyCommand(s.redisSocket, 'PING')).toBe('+PONG');
	}, T);

	test('aborted while starting (the backend shuts down): stops what it started and rejects', async () => {
		const e = env();
		const abort = new AbortController();
		const starting = startServices({
			dataDir: e.data, socketDir: e.sockets, pgBin: pgBinDir(), valkeyBin: valkeyBin(), pgUser: 'tester', pgDatabase: 'app',
			log: line => e.lines.push(line), signal: abort.signal,
		});
		const t0 = Date.now();
		while (!pgPids(e).length && Date.now() - t0 < 30_000) await Bun.sleep(20);
		expect(pgPids(e).length).toBeGreaterThan(0);
		abort.abort();
		await expect(starting).rejects.toThrow(/aborted/);
		expect(pgPids(e)).toEqual([]);
		expect(valkeyPids(e)).toEqual([]);
		// The next start owns the data dir again.
		const s = await start(e);
		expect(s.owner).toBe(true);
	}, T);

	test('a data directory too long for AF_UNIX sockets: they go to the socket directory; both too long is refused', async () => {
		const e = env();
		const data = join(e.data, 'x'.repeat(90));
		const s = await start({ ...e, data });
		expect(s.pgSocketDir).toBe(e.sockets);
		await s.stop();
		const long = `/tmp/${'x'.repeat(100)}`;
		await expect(startServices({ dataDir: data, socketDir: long, pgBin: pgBinDir(), valkeyBin: valkeyBin() }))
			.rejects.toThrow(/bytes; AF_UNIX allows 107/);
		expect(existsSync(long)).toBe(false);
	}, T);

	test('the services do not inherit the lock', async () => {
		const e = env();
		await start(e);
		const lockFile = join(realpathSync(e.data), 'services.lock');
		for (const pid of [...pgPids(e), ...valkeyPids(e)]) {
			const fds = readdirSync(`/proc/${pid}/fd`).map(fd => { try { return readlinkSync(`/proc/${pid}/fd/${fd}`); } catch { return ''; } });
			expect(fds).not.toContain(lockFile);
		}
		// Held: a second taker is refused (in this process too: flock locks belong to the open file).
		expect(await takeLock(e.data)).toBeNull();
	}, T);

	test('services of the data directory that answer but cannot be seen (another sandbox) block the start', async () => {
		const e = env();
		mkdirSync(join(e.data, 'run'));
		const foreign = createServer(() => {});
		await new Promise<void>(r => foreign.listen(join(e.data, 'run', '.s.PGSQL.5432'), r));
		const t0 = Date.now();
		await expect(start(e)).rejects.toThrow(/out of this backend's reach/);
		expect(Date.now() - t0).toBeGreaterThanOrEqual(9000); // waited for them to go first
		await new Promise(r => foreign.close(r));
		expect(pgPids(e)).toEqual([]);
	}, T);

	test('foreign services that go away while the new owner waits: it starts', async () => {
		const e = env();
		mkdirSync(join(e.data, 'run'));
		const foreign = createServer(() => {});
		await new Promise<void>(r => foreign.listen(join(e.data, 'run', 'redis.sock'), r));
		setTimeout(() => foreign.close(), 700);
		const s = await start(e);
		expect(await valkeyCommand(s.redisSocket, 'PING')).toBe('+PONG');
	}, T);

	test('stop kills the postmaster\'s children too before the lock goes (a postmaster that ignores SIGINT)', async () => {
		const e = env();
		const s = await start(e);
		const postmaster = Number(readFileSync(join(e.data, 'pg/postmaster.pid'), 'utf8').split('\n')[0]);
		process.kill(postmaster, 'SIGSTOP');
		await s.stop();
		expect([...pgPids(e), ...valkeyPids(e)]).toEqual([]);
		expect(await takeLock(e.data)).not.toBeNull();
	}, T);

	test('initdb leftovers of a killed first start are removed', async () => {
		const e = env();
		mkdirSync(join(e.data, 'pg.init-999999'), { recursive: true });
		writeFileSync(join(e.data, 'pg.init-999999/junk'), 'x');
		await start(e);
		expect(readdirSync(e.data).sort()).toEqual(['pg', 'run', 'services.lock', 'valkey']);
	}, T);
});
