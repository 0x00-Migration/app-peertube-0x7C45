// Bundled PostgreSQL and Valkey, run as child processes of the backend on AF_UNIX sockets only.
// Copied from the Misskey app (app-misskey-0x7C45 commit 54e4f8a, src/backend/services.ts: flock owner lock, sockets in
// <dataDir>/run/ shared across Dopame OS window sandboxes, every service process gone before the lock is released);
// keep the two in step.
//
// Layout in the data directory:
//   <dataDir>/pg/       PostgreSQL cluster (initdb on the first start, into pg.init-<pid>/ then renamed, so a crash
//                       during initdb never leaves a half-made cluster behind)
//   <dataDir>/valkey/   Valkey's working directory (append-only file in appendonlydir/)
//   <dataDir>/run/      sockets: .s.PGSQL.5432 (postgres -k, listen_addresses=''), redis.sock (valkey --port 0) and
//                       owner.sock (see below). Nothing listens on TCP.
//   <dataDir>/services.lock  the owner lock (flock)
// The sockets are in the data directory, not in the runtime's socket directory: on Dopame OS each window of an app runs
// in a sandbox of its own (own process, network and /run namespaces) with a backend of its own, and only the data
// directory is shared between them. A data directory whose run/ path is too long for AF_UNIX falls back to `socketDir`
// (then only backends of one sandbox share the services).
//
// One data directory, one set of services. Desktop sessions run several backends of one app at once (one per window,
// or two sessions of the same user), and two postmasters must never share a cluster. So:
//   - The backend that owns the services holds an exclusive flock() on <dataDir>/services.lock (through bun:ffi; the
//     lock is a property of the file, so it holds across those namespaces). The kernel releases it the moment that
//     process dies, SIGKILL included, so there is no stale lock to clean up; the services do not inherit it. (On
//     Node.js, without bun:ffi, an abstract Unix socket named after the data directory is the lock instead: it holds
//     within one network namespace only.)
//   - A backend that finds the lock taken connects to the owner's run/owner.sock and reuses the owner's services: the
//     owner answers with its socket paths once they are ready (a reuser arriving during startup waits for that). The
//     reuser keeps the connection open; when it closes (the owner stopped or died) the reuser's `lost` promise
//     resolves. A reuser whose services are lost starts them again in the same process (src/server.ts watchServices):
//     it becomes the owner, at the same socket paths, or reuses the next owner's; only if that fails does it exit and
//     let the runtime start it again.
//   - A reuser's stop() only drops its connection. The owner's stop() stops the services, even if reusers are still
//     connected (they get `lost`).
//   - A new owner first ends what a dead owner left behind: any process whose executable is postgres or valkey-server
//     and whose working directory is this data directory's pg/ or valkey/ (both programs chdir there) gets SIGINT
//     (postmaster: fast shutdown) or SIGTERM (valkey), then SIGKILL; then a postmaster.pid still present is stale and
//     removed (it may name a pid that now belongs to an unrelated process, which postgres itself would refuse), unless
//     a service still answers on its socket: one left in another sandbox, out of reach. The new owner then waits up to
//     10 s for it to go, and fails the start if it does not (the runtime starts the backend again).
//
// Stopping: SIGINT to postgres (SIGTERM would be a smart shutdown that waits for clients), SIGTERM to valkey (fsyncs
// the append-only file and exits), in parallel; SIGKILL after stopTimeoutMs (default 1 s), also to every postgres or
// valkey process of this data directory still running (the postmaster's children too) before the lock is released;
// stop() takes at most stopTimeoutMs + 0.5 s and leaves no timers behind.
//
// Durability: PostgreSQL commits are fsynced (WAL). Valkey uses appendonly with the default appendfsync everysec: the
// AOF is written before each reply, so a killed process loses nothing, but a host crash or power loss can lose about
// the last second of Valkey writes (queued jobs, caches).
//
// Linux only (/proc, abstract sockets). Socket paths must fit AF_UNIX's 107 bytes; startServices refuses longer ones.
//
// Nothing here is app-specific: the database, its superuser and extensions come from the options.
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync,
	rmSync, unlinkSync,
} from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { basename, dirname, join } from 'node:path';

export interface ServicesOptions {
	dataDir: string;
	socketDir: string;
	pgBin: string; // directory with initdb and postgres
	valkeyBin: string; // the valkey-server binary
	pgUser?: string; // superuser initdb creates (trust auth on the socket only); default 'postgres'
	pgDatabase?: string; // created if missing
	pgExtensions?: string[]; // created in pgDatabase (else in 'postgres') if missing
	log?: (line: string) => void;
	startTimeoutMs?: number; // default 60 s (first start includes initdb)
	stopTimeoutMs?: number; // before SIGKILL; default 1 s (stop() returns within it + 0.5 s)
	// Aborted (the backend is shutting down while the services start): startServices stops what it started so far and
	// rejects. The services run detached, so nothing else would stop them.
	signal?: AbortSignal;
}

function checkAborted(signal: AbortSignal | undefined) {
	if (signal?.aborted) throw new Error('[services] start aborted: shutting down');
}

export interface Services {
	pgSocketDir: string;
	pgPort: 5432;
	redisSocket: string;
	owner: boolean; // this backend started the services (else it reuses another backend's)
	// Resolves with a reason when the services go away without stop(): a service exited (owner), or the owner backend
	// stopped or died (reuser).
	lost: Promise<string>;
	stop(): Promise<void>;
}

export const PG_PORT = 5432 as const;
const PG_SOCKET = `.s.PGSQL.${PG_PORT}`;
const REDIS_SOCKET = 'redis.sock';
const OWNER_SOCKET = 'owner.sock';
const LOCK_FILE = 'services.lock';
// How long a new owner waits for services it cannot see (another sandbox's) to stop answering.
const FOREIGN_WAIT_MS = 10_000;
const EWOULDBLOCK = 11;
const IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// Waits for `promise` at most ms; true if it settled in time. The timer is cleared either way.
async function within(promise: Promise<unknown>, ms: number): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<false>(resolve => {
		timer = setTimeout(() => resolve(false), ms);
		(timer as { unref?: () => void }).unref?.();
	});
	try {
		return await Promise.race([promise.then(() => true), timeout]);
	} finally {
		clearTimeout(timer);
	}
}

const MAX_SOCKET_PATH = 107; // sun_path is 108 bytes on Linux, with its final NUL

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'EPERM';
	}
}

function signal(pid: number, sig: NodeJS.Signals) {
	try {
		process.kill(pid, sig);
	} catch {
		// already gone
	}
}

// The lock's name: one per data directory (its real path, so two spellings of one directory share it).
export function lockName(dataDir: string): string {
	const hash = createHash('sha256').update(realpathSync(dataDir)).digest('hex').slice(0, 40);
	return `\0dopame-services-${hash}`;
}

// ---- PostgreSQL wire protocol, just enough for trust auth over the socket and simple queries ----

export interface PgError extends Error {
	code?: string; // SQLSTATE, e.g. 57P03 "the database system is starting up"
}

// Runs the queries one after another in one session; resolves to each query's rows (text values).
export function pgQuery(
	socketDir: string, user: string, database: string, queries: string[], timeoutMs = 5000,
): Promise<(string | null)[][][]> {
	return new Promise((resolve, reject) => {
		const socket = createConnection(join(socketDir, PG_SOCKET));
		const results: (string | null)[][][] = [];
		let rows: (string | null)[][] = [];
		let next = 0;
		let buffer = Buffer.alloc(0);
		let done = false;
		const finish = (error?: Error) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			if (error) {
				socket.destroy();
				reject(error);
			} else {
				socket.end(Buffer.from([0x58, 0, 0, 0, 4])); // Terminate
				resolve(results);
			}
		};
		const timer = setTimeout(() => finish(new Error(`postgres: no answer within ${timeoutMs} ms`)), timeoutMs);
		socket.on('error', error => finish(error));
		socket.on('close', () => finish(new Error('postgres closed the connection')));
		socket.on('connect', () => {
			const params = Buffer.from(`user\0${user}\0database\0${database}\0\0`);
			const head = Buffer.alloc(8);
			head.writeInt32BE(8 + params.length, 0);
			head.writeInt32BE(196608, 4); // protocol 3.0
			socket.write(Buffer.concat([head, params]));
		});
		socket.on('data', chunk => {
			buffer = Buffer.concat([buffer, chunk]);
			while (buffer.length >= 5) {
				const length = buffer.readInt32BE(1);
				if (buffer.length < 1 + length) break;
				const type = String.fromCharCode(buffer[0]);
				const body = buffer.subarray(5, 1 + length);
				buffer = buffer.subarray(1 + length);
				if (type === 'R' && body.readInt32BE(0) !== 0) {
					finish(new Error(`postgres asks for authentication method ${body.readInt32BE(0)}; expected trust`));
				} else if (type === 'E') {
					const fields: Record<string, string> = {};
					for (const part of body.toString().split('\0')) if (part) fields[part[0]] = part.slice(1);
					finish(Object.assign(new Error(`postgres: ${fields.M ?? 'error'}`), { code: fields.C }) as PgError);
				} else if (type === 'D') {
					const row: (string | null)[] = [];
					let at = 2;
					for (let i = 0; i < body.readInt16BE(0); i++) {
						const n = body.readInt32BE(at);
						at += 4;
						row.push(n < 0 ? null : body.subarray(at, at + n).toString());
						if (n > 0) at += n;
					}
					rows.push(row);
				} else if (type === 'Z') { // ReadyForQuery: after startup, and after each query
					if (next > 0) results.push(rows);
					rows = [];
					if (next === queries.length) return finish();
					const sql = Buffer.from(`${queries[next++]}\0`);
					const head = Buffer.alloc(5);
					head[0] = 0x51; // Query
					head.writeInt32BE(4 + sql.length, 1);
					socket.write(Buffer.concat([head, sql]));
				}
			}
		});
	});
}

// ---- Valkey: one inline command, first reply line ----

export function valkeyCommand(socketPath: string, command: string, timeoutMs = 5000): Promise<string> {
	return new Promise((resolve, reject) => {
		const socket = createConnection(socketPath);
		let text = '';
		const timer = setTimeout(() => {
			socket.destroy();
			reject(new Error(`valkey: no answer within ${timeoutMs} ms`));
		}, timeoutMs);
		socket.on('connect', () => socket.write(`${command}\r\n`));
		socket.on('data', chunk => {
			text += chunk.toString();
			const end = text.indexOf('\r\n');
			if (end < 0) return;
			clearTimeout(timer);
			socket.destroy();
			resolve(text.slice(0, end));
		});
		socket.on('error', error => {
			clearTimeout(timer);
			reject(error);
		});
	});
}

// ---- processes ----

interface Child {
	name: string;
	process: ChildProcess;
	exited: Promise<string>; // "code N" / "signal X"
	running: boolean;
}

// Services run in a process group of their own (detached). The runtime stops a backend by signalling its whole
// process group: in the backend's group, Valkey and PostgreSQL would get that SIGTERM at the same moment as the backend
// and quit under the app while it still serves its last requests (its clients then log connection errors). Outside it,
// only the owner's stop() stops them, after the app has stopped. A backend SIGKILLed before stop() leaves them running
// until the next owner ends them (see above).
function startChild(name: string, file: string, args: string[], log: (line: string) => void): Child {
	const child = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
	const entry: Child = { name, process: child, running: true, exited: Promise.resolve('') };
	for (const stream of [child.stdout, child.stderr]) {
		let rest = '';
		stream?.setEncoding('utf8');
		stream?.on('data', (text: string) => {
			const lines = (rest + text).split('\n');
			rest = lines.pop() ?? '';
			for (const line of lines) if (line.trim()) log(`[${name}] ${line}`);
		});
		stream?.on('end', () => {
			if (rest.trim()) log(`[${name}] ${rest}`);
		});
	}
	entry.exited = new Promise(resolve => {
		const done = (how: string) => {
			if (!entry.running) return;
			entry.running = false;
			resolve(how);
		};
		child.on('exit', (code, sig) => done(sig ? `signal ${sig}` : `code ${code}`));
		child.on('error', error => done(`error ${error.message}`));
	});
	return entry;
}

// Stops the children: each gets its own stop signal, SIGKILL after timeoutMs. Then every process `leftovers` still
// finds gets SIGKILL too: a postmaster's own children (checkpointer, walwriter, backends) run in sessions of their own,
// so killing the postmaster leaves them writing the cluster for a moment. They must be gone before the owner lock is
// released: the next owner may run in another sandbox and could not see them. Returns within timeoutMs + 500 ms, with
// the pids still alive then (normally none).
async function stopChildren(
	children: { child: Child; sig: NodeJS.Signals }[], timeoutMs: number, leftovers: () => number[],
): Promise<number[]> {
	const running = children.filter(({ child }) => child.running);
	for (const { child, sig } of running) child.process.kill(sig);
	const all = Promise.all(running.map(({ child }) => child.exited));
	if (!await within(all, timeoutMs)) {
		for (const { child } of running) if (child.running) child.process.kill('SIGKILL');
	}
	const end = Date.now() + 500;
	const left = leftovers();
	for (const pid of left) signal(pid, 'SIGKILL');
	await within(all, Math.max(0, end - Date.now()));
	return await waitGone(left, Math.max(0, end - Date.now()));
}

// Waits, SIGKILLing again, until `pids` are gone: the lock must not be released while one of them may still write the
// data directory. Only a process exit (the shutdown's hard limit, the runtime's SIGKILL) ends the wait otherwise; the
// kernel then drops the lock with the process.
async function untilGone(pids: number[], log: (line: string) => void) {
	if (!pids.length) return;
	log(`[services] processes ${pids.join(',')} still running after SIGKILL; keeping the lock until they are gone`);
	let left = pids;
	while (left.length) {
		for (const pid of left) signal(pid, 'SIGKILL');
		left = await waitGone(left, 100);
	}
}

// Processes of `exe` whose working directory is `dir`.
export function processesIn(dir: string, exe: string): number[] {
	let real: string;
	try {
		real = realpathSync(dir);
	} catch {
		return [];
	}
	const found: number[] = [];
	for (const name of readdirSync('/proc')) {
		if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
		try {
			if (basename(readlinkSync(`/proc/${name}/exe`)).replace(/ \(deleted\)$/, '') !== exe) continue;
			if (readlinkSync(`/proc/${name}/cwd`) === real) found.push(Number(name));
		} catch {
			// gone, or not ours to inspect
		}
	}
	return found;
}

async function waitGone(pids: number[], timeoutMs: number): Promise<number[]> {
	const deadline = Date.now() + timeoutMs;
	let left = pids.filter(alive);
	while (left.length && Date.now() < deadline) {
		await sleep(50);
		left = left.filter(alive);
	}
	return left;
}

// Whether something accepts connections on the unix socket at `path`.
function answers(path: string, timeoutMs = 1000): Promise<boolean> {
	return new Promise(resolve => {
		const socket = createConnection(path);
		const done = (yes: boolean) => {
			clearTimeout(timer);
			socket.destroy();
			resolve(yes);
		};
		const timer = setTimeout(() => done(false), timeoutMs);
		socket.once('connect', () => done(true));
		socket.once('error', () => done(false));
	});
}

// Ends what a dead owner left running on this data directory, and removes a stale postmaster.pid.
async function endOrphans(pgDir: string, valkeyDir: string, sockDir: string, log: (line: string) => void, abort?: AbortSignal) {
	const postgres = processesIn(pgDir, 'postgres');
	const valkey = processesIn(valkeyDir, 'valkey-server');
	if (postgres.length || valkey.length) {
		log(`[services] ending processes left by an earlier backend: postgres ${postgres.join(',') || '-'}, valkey ${valkey.join(',') || '-'}`);
		let postmaster = 0;
		try {
			postmaster = Number(readFileSync(join(pgDir, 'postmaster.pid'), 'utf8').split('\n')[0]);
		} catch {
			// no pid file
		}
		// Fast shutdown through the postmaster ends its children too; without one, the children are ended directly.
		if (postgres.includes(postmaster)) signal(postmaster, 'SIGINT');
		else for (const pid of postgres) signal(pid, 'SIGTERM');
		for (const pid of valkey) signal(pid, 'SIGTERM');
		const left = await waitGone([...postgres, ...valkey], 5000);
		// Only what is still ours: a pid that exited meanwhile may already belong to another process.
		const still = new Set([...processesIn(pgDir, 'postgres'), ...processesIn(valkeyDir, 'valkey-server')]);
		for (const pid of left) if (still.has(pid)) signal(pid, 'SIGKILL');
		const stuck = await waitGone(left, 2000);
		if (stuck.length) throw new Error(`[services] processes ${stuck.join(',')} on ${pgDir} / ${valkeyDir} do not exit`);
	}
	// Services this process cannot see (another sandbox's) but that still answer: starting a second postmaster or
	// Valkey on the same files would corrupt them. Wait for them to go (their own backend may be ending them), at most
	// FOREIGN_WAIT_MS.
	const until = Date.now() + FOREIGN_WAIT_MS;
	for (;;) {
		const busy: string[] = [];
		for (const name of [PG_SOCKET, REDIS_SOCKET]) if (await answers(join(sockDir, name))) busy.push(join(sockDir, name));
		if (!busy.length) break;
		checkAborted(abort);
		if (Date.now() >= until) {
			throw new Error(`[services] services of ${dirname(pgDir)} still answer on ${busy.join(', ')} but run out of this backend's reach`);
		}
		await sleep(200);
	}
	// No postgres of ours runs now (and we hold the lock), so a postmaster.pid left behind is stale, and so is the
	// socket's lock file (it names a pid that may belong to an unrelated process by now, which postgres would refuse).
	if (existsSync(join(pgDir, 'postmaster.pid'))) {
		log('[services] removing a stale postmaster.pid');
		unlinkSync(join(pgDir, 'postmaster.pid'));
	}
	rmSync(join(sockDir, `${PG_SOCKET}.lock`), { force: true });
}

function run(file: string, args: string[]): Promise<{ code: number | null; output: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'] });
		let output = '';
		child.stdout?.on('data', d => output += d);
		child.stderr?.on('data', d => output += d);
		child.on('error', reject);
		child.on('close', code => resolve({ code, output }));
	});
}

async function initCluster(pgBin: string, pgDir: string, user: string, log: (line: string) => void) {
	if (existsSync(join(pgDir, 'PG_VERSION'))) return;
	if (existsSync(pgDir)) {
		if (readdirSync(pgDir).length) throw new Error(`${pgDir} exists but holds no PostgreSQL cluster (no PG_VERSION)`);
		rmSync(pgDir, { recursive: true });
	}
	const tmp = `${pgDir}.init-${process.pid}`;
	// Leftovers of an initdb that was killed (the lock makes sure no other initdb runs now).
	const parent = dirname(pgDir);
	for (const name of readdirSync(parent)) {
		if (name.startsWith(`${basename(pgDir)}.init-`)) rmSync(join(parent, name), { recursive: true, force: true });
	}
	log(`[services] initdb ${pgDir}`);
	const { code, output } = await run(join(pgBin, 'initdb'), [
		'-D', tmp, '-U', user, '--auth=trust', '-E', 'UTF8', '--locale=C', '--no-instructions',
	]);
	if (code !== 0) {
		rmSync(tmp, { recursive: true, force: true });
		throw new Error(`initdb failed (exit ${code}):\n${output}`);
	}
	renameSync(tmp, pgDir);
}

// Retries `attempt` until it succeeds, the child exits, or the deadline passes.
async function until<T>(what: string, child: Child, deadline: number, attempt: () => Promise<T>,
	signal?: AbortSignal): Promise<T> {
	let last: unknown;
	while (Date.now() < deadline) {
		checkAborted(signal);
		if (!child.running) throw new Error(`${child.name} exited (${await child.exited}) before ${what}`);
		try {
			return await attempt();
		} catch (error) {
			last = error;
		}
		await sleep(50);
	}
	throw new Error(`${child.name}: not ${what} in time: ${last instanceof Error ? last.message : String(last)}`);
}

const quote = (s: string) => `'${s.replace(/'/g, "''")}'`;

// ---- the lock ----

type Answer = { state: 'ready'; pgSocketDir: string; redisSocket: string; pid: number } | { state: 'stopping' | 'failed'; error?: string };

const LOCK_EX = 2;
const LOCK_NB = 4;
// flock(); returns 0, or errno.
type Flock = (fd: number, operation: number) => number;
let flockFn: Flock | null | undefined;

// libc's flock() through bun:ffi; null on Node.js (no bun:ffi). On Bun a libc that cannot be loaded is an error, not a
// reason to fall back to the abstract-socket lock, which does not hold across sandboxes.
async function loadFlock(): Promise<Flock | null> {
	if (flockFn !== undefined) return flockFn;
	if (typeof Bun === 'undefined') return flockFn = null;
	let ffi: typeof import('bun:ffi');
	try {
		ffi = await import('bun:ffi');
	} catch {
		return flockFn = null;
	}
	const { dlopen, FFIType, read } = ffi;
	const libc = dlopen('libc.so.6', {
		flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
		__errno_location: { args: [], returns: FFIType.ptr },
	});
	flockFn = (fd, operation) => {
		if (libc.symbols.flock(fd, operation) === 0) return 0;
		const where = libc.symbols.__errno_location();
		// flock failed: errno 0 (unreadable) must not count as "taken".
		const errno = where ? read.i32(where, 0) : -1;
		return errno || -1;
	};
	return flockFn;
}

export interface Lock {
	// The fallback lock (an abstract socket) is also the owner's channel.
	server?: Server;
	release(): void;
}

// Takes the owner lock of `dataDir`, or null if another backend holds it.
export async function takeLock(dataDir: string): Promise<Lock | null> {
	const flock = await loadFlock();
	if (!flock) {
		const server = await listen(lockName(dataDir));
		return server ? { server, release: () => server.close() } : null;
	}
	// Opened close-on-exec (as every file Bun and Node.js open): the services do not inherit the lock.
	const fd = openSync(join(dataDir, LOCK_FILE), 'a', 0o600);
	const errno = flock(fd, LOCK_EX | LOCK_NB);
	if (errno !== 0 && errno !== EWOULDBLOCK) {
		closeSync(fd);
		throw new Error(`[services] flock(${join(dataDir, LOCK_FILE)}) failed (errno ${errno})`);
	}
	if (errno === 0) {
		let held = true;
		return {
			release: () => {
				if (held) closeSync(fd);
				held = false;
			},
		};
	}
	closeSync(fd);
	return null;
}

// Where the services' sockets go: the data directory's run/ (shared by every sandbox), or `socketDir` when that path
// is too long for AF_UNIX. The owner's channel goes with them (on run/ only: else the abstract name).
function socketPlaces(dataDir: string, socketDir: string): { sockDir: string; channel: string } {
	const runDir = join(dataDir, 'run');
	const fits = (dir: string) => [PG_SOCKET, REDIS_SOCKET, OWNER_SOCKET].every(n => Buffer.byteLength(join(dir, n)) <= MAX_SOCKET_PATH);
	if (fits(runDir)) return { sockDir: runDir, channel: join(runDir, OWNER_SOCKET) };
	for (const socket of [PG_SOCKET, REDIS_SOCKET]) {
		const path = join(socketDir, socket);
		const bytes = Buffer.byteLength(path);
		if (bytes > MAX_SOCKET_PATH) {
			throw new Error(`[services] socket path ${path} is ${bytes} bytes; AF_UNIX allows ${MAX_SOCKET_PATH}: use a shorter socket directory`);
		}
	}
	return { sockDir: socketDir, channel: lockName(dataDir) };
}

function listen(name: string): Promise<Server | null> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once('error', error => {
			if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') resolve(null);
			else reject(error);
		});
		server.listen(name, () => {
			server.unref();
			resolve(server);
		});
	});
}

// Connects to the owner and waits for its first answer. The connection is returned open for a 'ready' answer.
function ask(name: string, timeoutMs: number): Promise<{ answer: Answer | null; socket: Socket }> {
	return new Promise(resolve => {
		const socket = createConnection(name);
		let text = '';
		let settled = false;
		const settle = (answer: Answer | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (!answer || answer.state !== 'ready') socket.destroy();
			resolve({ answer, socket });
		};
		const timer = setTimeout(() => settle(null), timeoutMs);
		socket.on('data', chunk => {
			text += chunk.toString();
			const end = text.indexOf('\n');
			if (end < 0) return;
			try {
				settle(JSON.parse(text.slice(0, end)));
			} catch {
				settle(null);
			}
		});
		socket.on('error', () => settle(null));
		socket.on('close', () => settle(null));
	});
}

// ---- start ----

export async function startServices(opts: ServicesOptions): Promise<Services> {
	const log = opts.log ?? (line => console.error(line));
	const user = opts.pgUser ?? 'postgres';
	const database = opts.pgDatabase;
	const extensions = opts.pgExtensions ?? [];
	for (const name of [user, ...(database ? [database] : []), ...extensions]) {
		if (!IDENT.test(name)) throw new Error(`[services] not a plain SQL identifier: ${JSON.stringify(name)}`);
	}
	const deadline = Date.now() + (opts.startTimeoutMs ?? 60_000);
	mkdirSync(opts.dataDir, { recursive: true });
	const places = socketPlaces(realpathSync(opts.dataDir), opts.socketDir);

	while (true) {
		checkAborted(opts.signal);
		const lock = await takeLock(opts.dataDir);
		if (lock) return own(lock, places, opts, log, user, database, extensions, deadline);
		// Another backend owns the services: wait for its answer (it may still be starting them, or not listen yet).
		const { answer, socket } = await ask(places.channel, Math.max(0, deadline - Date.now()));
		let problem = answer && 'error' in answer && answer.error ? answer.error : 'no ready answer';
		if (answer?.state === 'ready') {
			try {
				await pgQuery(answer.pgSocketDir, user, 'postgres', ['SELECT 1'], 2000);
				const pong = await valkeyCommand(answer.redisSocket, 'PING', 2000);
				if (pong !== '+PONG') throw new Error(`valkey answered ${pong}`);
				checkAborted(opts.signal);
				log(`[services] reusing the services of backend ${answer.pid} (${answer.pgSocketDir}, ${answer.redisSocket})`);
				return reuse(answer, socket);
			} catch (error) {
				// The owner may have stopped right after answering: try again, possibly as the owner.
				socket.destroy();
				problem = `the services of backend ${answer.pid} do not answer: ${(error as Error).message}`;
			}
		}
		if (Date.now() >= deadline) {
			throw new Error(`[services] another backend holds ${opts.dataDir} and its services did not become ready: ${problem}`);
		}
		await sleep(100); // the owner is stopping or failed: try again, possibly as the owner
	}
}

function reuse(answer: Extract<Answer, { state: 'ready' }>, socket: Socket): Services {
	let stopped = false;
	socket.unref();
	const lost = new Promise<string>(resolve => {
		socket.on('close', () => {
			if (!stopped) resolve(`the backend that runs the services (${answer.pid}) stopped`);
		});
		socket.on('error', () => {});
	});
	return {
		pgSocketDir: answer.pgSocketDir,
		pgPort: PG_PORT,
		redisSocket: answer.redisSocket,
		owner: false,
		lost,
		stop: async () => {
			stopped = true;
			socket.destroy();
		},
	};
}

async function own(
	lock: Lock, places: { sockDir: string; channel: string }, opts: ServicesOptions, log: (line: string) => void,
	user: string, database: string | undefined, extensions: string[], deadline: number,
): Promise<Services> {
	const pgDir = join(opts.dataDir, 'pg');
	const valkeyDir = join(opts.dataDir, 'valkey');
	const { sockDir } = places;
	const redisSocket = join(sockDir, REDIS_SOCKET);
	mkdirSync(sockDir, { recursive: true, mode: 0o700 });
	let server = lock.server;
	if (!server) {
		// We hold the lock: an owner.sock still there is a dead owner's.
		if (!places.channel.startsWith('\0')) rmSync(places.channel, { force: true });
		server = await listen(places.channel);
		if (!server) {
			lock.release();
			throw new Error(`[services] cannot listen on ${places.channel}`);
		}
	}
	const channel = server;
	const leftovers = () => [...processesIn(pgDir, 'postgres'), ...processesIn(valkeyDir, 'valkey-server')];
	const release = () => {
		channel.close();
		lock.release();
	};
	let answer: Answer | null = null;
	const clients = new Set<Socket>();
	const tell = (socket: Socket) => {
		if (answer) socket.write(`${JSON.stringify(answer)}\n`);
		if (answer && answer.state !== 'ready') socket.end();
	};
	channel.on('connection', socket => {
		socket.unref();
		socket.on('error', () => {});
		socket.on('close', () => clients.delete(socket));
		clients.add(socket);
		tell(socket);
	});
	const announce = (a: Answer) => {
		answer = a;
		for (const socket of clients) tell(socket);
	};

	let postgres: Child | undefined;
	let valkey: Child | undefined;
	let stopping = false;
	try {
		if (process.getuid?.() === 0) throw new Error('PostgreSQL does not run as root');
		mkdirSync(valkeyDir, { recursive: true, mode: 0o700 });
		checkAborted(opts.signal);
		await endOrphans(pgDir, valkeyDir, sockDir, log, opts.signal);
		await initCluster(opts.pgBin, pgDir, user, log);
		chmodSync(pgDir, 0o700);
		checkAborted(opts.signal);

		// A postmaster SIGKILLed on its own can leave children that still hold its shared memory for a moment; postgres
		// then refuses to start, so a start that ends at once is tried again.
		for (let attempt = 1; ; attempt++) {
			postgres = startChild('postgres', join(opts.pgBin, 'postgres'), [
				'-D', pgDir, '-k', sockDir, '-c', 'listen_addresses=', '-c', 'unix_socket_permissions=0700',
			], log);
			try {
				await until('accepting connections', postgres, deadline, () => pgQuery(sockDir, user, 'postgres', ['SELECT 1'], 2000), opts.signal);
				break;
			} catch (error) {
				if (postgres.running || attempt >= 3 || Date.now() >= deadline || opts.signal?.aborted) throw error;
				log(`[services] ${(error as Error).message}; trying again`);
				await endOrphans(pgDir, valkeyDir, sockDir, log, opts.signal);
				await sleep(500);
			}
		}
		const pg = postgres;
		const queries = [];
		if (database) {
			const [rows] = await pgQuery(sockDir, user, 'postgres', [`SELECT 1 FROM pg_database WHERE datname = ${quote(database)}`]);
			if (!rows.length) {
				log(`[services] creating database ${database}`);
				queries.push(`CREATE DATABASE "${database}"`);
			}
		}
		if (queries.length) await pgQuery(sockDir, user, 'postgres', queries, 30_000);
		if (extensions.length) {
			await pgQuery(sockDir, user, database ?? 'postgres',
				extensions.map(e => `CREATE EXTENSION IF NOT EXISTS "${e}"`), 30_000);
		}

		checkAborted(opts.signal);
		valkey = startChild('valkey', opts.valkeyBin, [
			'--port', '0', '--unixsocket', redisSocket, '--unixsocketperm', '700', '--dir', valkeyDir,
			'--appendonly', 'yes', '--save', '', '--daemonize', 'no',
		], log);
		const vk = valkey;
		await until('answering PING', vk, deadline, async () => {
			const pong = await valkeyCommand(redisSocket, 'PING', 2000);
			if (pong !== '+PONG') throw new Error(`valkey answered ${pong}`); // -LOADING while it reads the AOF
		}, opts.signal);
		checkAborted(opts.signal);

		const lost = new Promise<string>(resolve => {
			for (const child of [pg, vk]) {
				child.exited.then(how => {
					if (!stopping) {
						log(`[services] ${child.name} exited unexpectedly (${how})`);
						// Reusers lose the services too: drop their connections so their `lost` resolves, and turn away
						// backends that come later.
						announce({ state: 'failed', error: `${child.name} exited (${how})` });
						for (const socket of clients) socket.destroy();
						resolve(`${child.name} exited (${how})`);
					}
				});
			}
		});
		announce({ state: 'ready', pgSocketDir: sockDir, redisSocket, pid: process.pid });
		log(`[services] postgres and valkey ready (${sockDir})`);

		let stopped: Promise<void> | undefined;
		return {
			pgSocketDir: sockDir,
			pgPort: PG_PORT,
			redisSocket,
			owner: true,
			lost,
			stop: () => stopped ??= (async () => {
				stopping = true;
				announce({ state: 'stopping' });
				for (const socket of clients) socket.destroy();
				await untilGone(await stopChildren([{ child: vk, sig: 'SIGTERM' }, { child: pg, sig: 'SIGINT' }], opts.stopTimeoutMs ?? 1000, leftovers), log);
				release();
				log('[services] stopped');
			})(),
		};
	} catch (error) {
		stopping = true;
		announce({ state: 'failed', error: (error as Error).message });
		const started = [valkey && { child: valkey, sig: 'SIGTERM' as const }, postgres && { child: postgres, sig: 'SIGINT' as const }];
		await untilGone(await stopChildren(started.filter(x => !!x), opts.stopTimeoutMs ?? 1000, leftovers), log);
		release();
		throw error;
	}
}
