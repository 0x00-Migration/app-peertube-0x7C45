// Thin backend: starts the bundled PostgreSQL and Valkey, writes PeerTube's configuration into the data directory,
// then runs upstream PeerTube's own built server (upstream/dist/server.js) in this process. On the first start it
// serves the setup page instead, where the user chooses the administrator's password; PeerTube then starts here, on
// the same socket, and creates `root` with that password (PT_INITIAL_ROOT_PASSWORD, read once by its installer).
import { mkdirSync } from 'node:fs';
import { Server as HttpServer } from 'node:http';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { configDir, enforceLocalConfig, writeProductionYaml } from './backend/config';
import { shouldExitOnError } from './backend/fatal';
import {
  dataDir, ffmpegBin, ffprobeBin, pgBinDir, socketDir, upstreamRoot, valkeyBin,
} from './backend/paths';
import { pgQuery, startServices, type Services } from './backend/services';
import { fixRuntimeRequests } from './backend/runtime-requests';
import { serveSetup } from './backend/setup-page';
import { startingServer, startupDeadline, type StartingServer } from './backend/starting';
import { closeServer, guardExit, interceptExit, makeShutdown } from './backend/shutdown';
import { loadState, saveState, type State } from './backend/state';

// The whole shutdown at most SHUTDOWN_LIMIT_MS (the runtime sends SIGKILL 3 s after SIGTERM). PeerTube's own graceful
// shutdown gets PEERTUBE_STOP_MS of it (usually ~50 ms; it waits up to 2 s for busy HTTP connections by itself),
// PostgreSQL and Valkey at most SERVICES_STOP_MS + 0.4 s (services.ts; a fast PostgreSQL shutdown takes ~50 ms).
const SHUTDOWN_LIMIT_MS = 2700;
const PEERTUBE_STOP_MS = 1200;
const SERVICES_STOP_MS = 1000;
const SETUP_DRAIN_MS = 500;
const PORT = Number(process.env.PORT) || 3000;
// The setup page or PeerTube must listen within this long after the backend started (restarts: 4–8 s here; PeerTube
// runs its migrations inside its own load, which we cannot watch, so the limit is generous). A start that hangs (a
// service that never answers, a migration stuck on a lock) ends the backend with exit code 1 instead of leaving the
// window on the starting page: the runtime then restarts it, or reports it after repeated crashes.
const STARTUP_LIMIT_MS = Number(process.env.PEERTUBE_STARTUP_LIMIT_MS ?? 600_000);
const PG_USER = 'peertube';
const PG_DATABASE = 'peertube_prod';

let services: Services | undefined;
// The services' start while it runs: a shutdown meanwhile aborts it and waits for it to settle, then stops what it
// returned (the services run detached; nothing else would stop them).
let servicesStart: Promise<Services> | undefined;
const startAbort = new AbortController();
// Cancels the startup deadline (set in main()).
let startedInTime: () => void = () => {};
// The placeholder that answers from the first moment until the setup page or PeerTube listens (starting.ts).
let starting: StartingServer | undefined;
// What serves now: the setup page, then PeerTube. Replaced as the backend moves from one to the other.
let stopCurrent: () => Promise<void> = async () => {};

// process.exit as it was before PeerTube loaded. Once the shutdown has begun, process.exit is replaced for good
// (interceptExit): PeerTube's own exits (its graceful shutdown's exit(0), or exit(-1) when its startup fails because
// the services went away under it) then end nothing, and only our shutdown exits, with 0.
const exitNow = process.exit.bind(process) as (code?: number) => never;

let exitHook: ReturnType<typeof interceptExit> | undefined;

const shutdown = makeShutdown({
  stop: async () => {
    exitHook = interceptExit();
    startAbort.abort();
    await starting?.close();
    await stopCurrent();
    const started = services ?? await servicesStart?.catch(() => undefined);
    await started?.stop();
  },
  limitMs: SHUTDOWN_LIMIT_MS,
  exit: code => exitNow(code),
});

// The HTTP server that serves now (setup page or PeerTube's). Once it listens, errors are logged and never exit: a
// crash loop would make the runtime stop restarting the backend (4 crashes a minute). Before that nothing can serve
// the window, so the process exits and the runtime restarts it.
let serving: { listening: boolean } | undefined;

function onUncaughtException(error: unknown) {
  // During the shutdown, PeerTube may still be starting (migrations, installer) when the services stop under it: what
  // fails then is expected and must not turn the clean exit 0 into a crash.
  if (shutdown.started) {
    console.log(`[peertube] shutdown: ignored ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  console.error('[peertube] uncaught exception:', error);
  if (shouldExitOnError(serving)) {
    console.error('[peertube] not listening yet: exiting so the runtime restarts the backend');
    void fatalExit();
  }
}

// Exit 1 after a fatal error. The services run in their own process group (services.ts), so the runtime's restart
// would not end them: they are stopped first (bounded), not left for the next start to clean up.
let exiting = false;
async function fatalExit(): Promise<never> {
  if (!exiting) {
    exiting = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([services?.stop(), new Promise(r => { timer = setTimeout(r, SERVICES_STOP_MS + 500); })]);
    clearTimeout(timer);
    exitNow(1);
  }
  return new Promise<never>(() => {});
}

process.on('unhandledRejection', reason => {
  if (shutdown.started) console.log(`[peertube] shutdown: ignored ${reason instanceof Error ? reason.message : String(reason)}`);
  else console.error('[peertube] unhandled rejection:', reason);
});
process.on('uncaughtException', onUncaughtException);
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

type Listener = (...args: unknown[]) => void;

// Runs `load` and returns the listeners it added to process for `events`, removed again.
async function takeNewListeners<T>(events: string[], load: () => Promise<T>): Promise<{ value: T; taken: Map<string, Listener[]> }> {
  const before = new Map(events.map(e => [e, new Set(process.listeners(e as 'exit'))]));
  const taken = new Map<string, Listener[]>();
  try {
    const value = await load();
    return { value, taken };
  } finally {
    for (const e of events) {
      const added = process.listeners(e as 'exit').filter(l => !before.get(e)!.has(l)) as Listener[];
      for (const l of added) process.removeListener(e, l);
      taken.set(e, added);
    }
  }
}

// A path the bundler cannot follow: upstream stays out of server.js and is loaded from the shipped files.
function importAtRuntime(...parts: string[]): Promise<unknown> {
  return import(pathToFileURL(join(...parts)).href);
}

// The environment upstream reads at load time; complete before its first import.
function peertubeEnv(dir: string): Record<string, string> {
  const ffmpegDir = join(ffmpegBin(), '..');
  return {
    NODE_ENV: 'production',
    // default.yaml from the package, then our production.yaml (and the admin's local-production.json) from the data dir
    NODE_CONFIG_DIR: [join(upstreamRoot(), 'config'), configDir(dir)].join(delimiter),
    // where the admin UI writes local-production.json (by default: next to default.yaml, in the read-only package)
    PEERTUBE_LOCAL_CONFIG: configDir(dir),
    FFMPEG_PATH: ffmpegBin(),
    FFPROBE_PATH: ffprobeBin(),
    PATH: `${ffmpegDir}${delimiter}${process.env.PATH ?? '/usr/bin:/bin'}`,
    TMPDIR: join(dir, 'tmp'),
  };
}

// Does PeerTube's database already have users (an earlier start created root)?
async function usersExist(s: Services): Promise<boolean> {
  const [[table]] = await pgQuery(s.pgSocketDir, PG_USER, PG_DATABASE, [`SELECT to_regclass('public."user"') IS NOT NULL`]);
  if (table?.[0] !== 't') return false;
  const [rows] = await pgQuery(s.pgSocketDir, PG_USER, PG_DATABASE, ['SELECT 1 FROM "user" LIMIT 1']);
  return rows.length > 0;
}

// Puts process.exit back once PeerTube listens (set by startPeerTube).
let peertubeListening: () => void = () => {};

// Runs upstream's server in this process.
async function startPeerTube(dir: string, state: State, password?: string) {
  if (password) process.env.PT_INITIAL_ROOT_PASSWORD = password;
  serving = undefined; // the setup page's server, closed by now
  // PeerTube does not export its HTTP server: catch it when it listens (after migrations and the installer). The
  // wrapper sits on http.Server.prototype, over whatever listen() is there (the acde-listen preload's, on Bun its own).
  const proto = HttpServer.prototype as unknown as { listen: (...a: unknown[]) => unknown };
  const own = Object.getOwnPropertyDescriptor(proto, 'listen');
  const listen = proto.listen;
  const unhook = () => {
    if (own) Object.defineProperty(proto, 'listen', own);
    else delete (proto as { listen?: unknown }).listen;
  };
  proto.listen = function (this: HttpServer, ...args: unknown[]) {
    unhook();
    serving = this;
    fixRuntimeRequests(this);
    this.once('listening', () => {
      // The installer has run: root exists, with the chosen password. It leaves the environment (ffmpeg children).
      delete process.env.PT_INITIAL_ROOT_PASSWORD;
      if (password && !state.adminPasswordSet) {
        state.adminPasswordSet = true;
        saveState(dir, state);
      }
      startedInTime();
      peertubeListening();
      console.log('[peertube] PeerTube is listening');
    });
    this.once('error', error => onUncaughtException(error));
    // The starting page leaves the socket to PeerTube first (PeerTube waits for the 'listening' event).
    const placeholder = starting;
    starting = undefined;
    if (!placeholder) return listen.apply(this, args);
    void placeholder.close().then(() => listen.apply(this, args)).catch(error => onUncaughtException(error));
    return this;
  };

  let peertubeSignal: Listener | undefined;
  stopCurrent = async () => {
    if (!peertubeSignal) {
      if (serving) await closeServer(serving as unknown as HttpServer, SETUP_DRAIN_MS);
      return;
    }
    // PeerTube's graceful shutdown ends with process.exit(0): wait for that call (intercepted since the shutdown
    // began) instead of letting it end us.
    const hook = exitHook ?? interceptExit();
    peertubeSignal('SIGTERM');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = await Promise.race([
      hook.exited.then(() => true),
      new Promise<boolean>(r => { timer = setTimeout(r, PEERTUBE_STOP_MS, false); }),
    ]);
    clearTimeout(timer);
    if (!done) console.log(`[peertube] shutdown: PeerTube still busy after ${PEERTUBE_STOP_MS} ms`);
  };

  // Until PeerTube listens, its process.exit(-1) (startup failed: database, migrations, Redis …) goes through
  // fatalExit(), which stops PostgreSQL and Valkey before exiting 1. After the shutdown began, the shutdown's own
  // interceptExit() takes every exit.
  const exitGuard = guardExit(() => !shutdown.started && !serving?.listening, code => {
    console.error(`[peertube] PeerTube exited with code ${code} before listening: stopping the services, exiting`);
    void fatalExit();
  });
  peertubeListening = () => exitGuard.restore();

  try {
    // PeerTube registers SIGINT/SIGTERM handlers (its graceful shutdown, which exits the process) and, in its logger,
    // uncaughtException/unhandledRejection handlers that exit on any error. Ours replace them: the shutdown runs
    // PeerTube's handler and then stops the services; errors are logged without ending a running backend.
    const { taken } = await takeNewListeners(['SIGTERM', 'SIGINT', 'uncaughtException', 'unhandledRejection'],
      () => importAtRuntime(upstreamRoot(), 'dist', 'server.js'));
    peertubeSignal = taken.get('SIGTERM')?.[0];
    if (!peertubeSignal) console.error('[peertube] PeerTube registered no SIGTERM handler; shutdown will not drain it');
  } catch (error) {
    if (shutdown.started) return;
    console.error('[peertube] failed to load the PeerTube server:', error);
    void fatalExit();
  }
}

async function main() {
  const dir = dataDir();
  mkdirSync(join(dir, 'tmp'), { recursive: true });
  const state = loadState(dir);
  // Listen at once: the runtime gives a backend about 10 s, PeerTube needs PostgreSQL, Valkey and its own boot first.
  starting = startingServer(server => server.listen(PORT, () => console.log('[peertube] starting page listening')));
  startedInTime = startupDeadline(STARTUP_LIMIT_MS, () => {
    if (shutdown.started || serving?.listening) return;
    console.error(`[peertube] neither the setup page nor PeerTube listened within ${STARTUP_LIMIT_MS / 1000} s of the` +
      " backend's start; exiting so the runtime restarts it");
    void shutdown('start timed out', 1);
  });
  starting.setPhase('PostgreSQL / Valkey…');
  try {
    servicesStart = startServices({
      dataDir: dir, socketDir: socketDir(), pgBin: pgBinDir(), valkeyBin: valkeyBin(),
      pgUser: PG_USER, pgDatabase: PG_DATABASE, pgExtensions: ['pg_trgm', 'unaccent'], stopTimeoutMs: SERVICES_STOP_MS,
      log: line => console.log(line), signal: startAbort.signal,
    });
    services = await servicesStart;
  } catch (error) {
    if (shutdown.started) return; // aborted by the shutdown, which stops what was started
    console.error('[peertube] cannot start PostgreSQL / Valkey:', error);
    process.exit(1);
  }
  writeProductionYaml({
    dataDir: dir, pgSocketDir: services.pgSocketDir, redisSocket: services.redisSocket,
    ffmpeg: ffmpegBin(), ffprobe: ffprobeBin(), secret: state.secret, port: PORT,
  });
  const reset = enforceLocalConfig(dir);
  if (reset.length) console.log(`[peertube] reset in local-production.json (HLS cannot play here): ${reset.join(', ')}`);
  Object.assign(process.env, peertubeEnv(dir));

  // A service that dies under us (or, for a backend reusing another backend's services, that backend stopping) leaves
  // PeerTube without its database: stop what is left and exit 1, so the runtime starts the backend again.
  const running = services;
  void running.lost.then(async reason => {
    if (shutdown.started) return;
    console.error(`[peertube] services lost (${reason}); exiting so the runtime restarts the backend`);
    await fatalExit();
  });

  // The database decides, not state.json: root exists once PeerTube's installer ran (even if that start ended before
  // it could be recorded), and a flag without users (a data dir whose database was reset) means setup again.
  const hasUsers = await usersExist(services);
  if (hasUsers !== state.adminPasswordSet) {
    state.adminPasswordSet = hasUsers;
    saveState(dir, state);
  }
  if (shutdown.started) return;
  starting?.setPhase('PeerTube…');
  if (hasUsers) return startPeerTube(dir, state);
  await starting?.close();
  starting = undefined;
  if (shutdown.started) return;
  const setup = serveSetup(PORT, password => {
    if (shutdown.started) return; // the window closed meanwhile: do not start PeerTube under the shutdown
    return startPeerTube(dir, state, password);
  });
  serving = setup;
  setup.once('listening', () => startedInTime());
  setup.once('error', error => onUncaughtException(error));
  stopCurrent = async () => { await closeServer(setup, SETUP_DRAIN_MS); };
}

await main();
