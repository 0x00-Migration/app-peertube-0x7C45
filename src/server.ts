// Thin backend: starts the bundled PostgreSQL and Valkey, writes PeerTube's configuration into the data directory,
// then runs upstream PeerTube's own built server (upstream/dist/server.js) in this process. On the first start it
// serves the setup page instead, where the user chooses the administrator's password; PeerTube then starts here and
// creates `root` with that password (PT_INITIAL_ROOT_PASSWORD, read once by its installer).
//
// The runtime's socket belongs to the front door (src/backend/front-door.ts) from the first moment to the end: the
// setup page, PeerTube and the starting page listen on private sockets, and each connection is piped to whichever
// should answer (held until the app listens, the starting page after HOLD_MS).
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
import { frontDoor, internalSocket } from './backend/front-door';
import { fixRuntimeRequests } from './backend/runtime-requests';
import { serveSetup } from './backend/setup-page';
import { startingServer, startupDeadline, type StartingServer } from './backend/starting';
import { closeServer, guardExit, interceptExit, makeShutdown, quietPeerTubeErrors } from './backend/shutdown';
import { loadState, saveState, type State } from './backend/state';

// The whole shutdown at most SHUTDOWN_LIMIT_MS (the runtime sends SIGKILL 3 s after SIGTERM). PeerTube's own graceful
// shutdown gets PEERTUBE_STOP_MS of it (usually ~50 ms; it waits up to 2 s for busy HTTP connections by itself),
// PostgreSQL and Valkey at most SERVICES_STOP_MS + 0.5 s (services.ts: SIGKILL after SERVICES_STOP_MS, then every
// process of the data directory gone before the lock is released): 0.5 + 1.5 + 0.5 = 2.5 s. A fast PostgreSQL shutdown
// takes ~50 ms, but its shutdown checkpoint right after an upload took ~0.95 s in the Dopame OS guest, where every page
// reload stops the backend.
const SHUTDOWN_LIMIT_MS = 2700;
const PEERTUBE_STOP_MS = 500;
const SERVICES_STOP_MS = 1500;
const SETUP_DRAIN_MS = 500;
const PORT = Number(process.env.PORT) || 3000;
// The setup page or PeerTube must listen within this long after the backend started (restarts: 4–8 s here; PeerTube
// runs its migrations inside its own load, which we cannot watch, so the limit is generous). A start that hangs (a
// service that never answers, a migration stuck on a lock) ends the backend with exit code 1 instead of leaving the
// window on the starting page: the runtime then restarts it, or reports it after repeated crashes.
const STARTUP_LIMIT_MS = Number(process.env.PEERTUBE_STARTUP_LIMIT_MS ?? 600_000);
// How long a connection waits for the setup page or PeerTube before the starting page answers it. Measured in the
// Dopame OS guest: the runtime does not time out a request held for 65 s, but a window shows nothing until its first
// answer, and during a reload the window is gone until the new page answers. PeerTube with data takes 4.5–9 s to
// listen there, and its load blocks the event loop (beforePeerTubeLoads below), so holding for PeerTube would only
// keep the window away; the hold covers the services' start (0.4–3 s) and the setup page handing over to PeerTube.
// The starting page then polls and navigates (location.replace, which, unlike a reload, does not restart the
// backend: no loop whatever the hold).
const HOLD_MS = Number(process.env.PEERTUBE_HOLD_MS ?? 2000);
const PG_USER = 'peertube';
const PG_DATABASE = 'peertube_prod';

let services: Services | undefined;
// The services' start while it runs: a shutdown meanwhile aborts it and waits for it to settle, then stops what it
// returned (the services run detached; nothing else would stop them).
let servicesStart: Promise<Services> | undefined;
const startAbort = new AbortController();
// Cancels the startup deadline (set in main()).
let startedInTime: () => void = () => {};
// The placeholder that answers connections held too long until the setup page or PeerTube listens (starting.ts).
let starting: StartingServer | undefined;
let startingPath: string | undefined;
// The runtime's socket: pipes every connection to what should answer it (front-door.ts).
const door = frontDoor({ holdMs: HOLD_MS, starting: () => (starting ? startingPath : undefined), log: line => console.log(line) });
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
    door.close(); // no new connections; held ones end
    await starting?.close();
    await stopCurrent();
    const summary = quietPeerTubeErrors();
    // A start still running (also a takeover's, watchServices) is aborted and waited for; what it returned is stopped.
    const started = services ?? await servicesStart?.catch(() => undefined);
    await started?.stop();
    summary();
    door.destroyAll();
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
    // A start still running (also a takeover's) is aborted and waited for, so no service outlives this process's lock.
    startAbort.abort();
    const stopServices = (async () => {
      const s = services ?? await servicesStart?.catch(() => undefined);
      await s?.stop();
    })();
    await Promise.race([stopServices, new Promise(r => { timer = setTimeout(r, SERVICES_STOP_MS + 500); })]);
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

// The services went away without stop(). On Dopame OS each window's backend runs in its own sandbox, and a page reload
// starts the new backend while the old one may still be shutting down: the new one then reuses the old one's services
// (services.ts: flock on <dataDir>/services.lock, sockets in <dataDir>/run/) and loses them a moment later. Before
// PeerTube starts, main() waits for that (ownServices). Once PeerTube runs, a backend that still loses its owner takes
// the services over in this process, at the same socket paths, and PeerTube's database and Redis clients reconnect
// (they do once PeerTube listens; its start itself would exit on a missing database). When that fails, or a service of
// our own exited: nothing works without them, so stop what is left and exit 1, and the runtime starts the backend
// again.
const TAKEOVER_LIMIT_MS = 20_000;
// A backend that starts while the previous one (a reload) still owns the services reuses them, and they go away within
// that backend's shutdown (at most 2.5 s). PeerTube's own start checks the database at load and exits if it vanishes,
// so before PeerTube starts, a reuser waits up to REUSE_SETTLE_MS for its owner to go and then owns the services
// itself. An owner still there after that (another session of the same data) keeps being reused.
const REUSE_SETTLE_MS = 10_000;
async function ownServices(current: Services, restart: () => Promise<Services>): Promise<Services> {
  if (current.owner) return current;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reason = await Promise.race([current.lost,
    new Promise<undefined>(r => { timer = setTimeout(r, REUSE_SETTLE_MS, undefined); })]);
  clearTimeout(timer);
  if (reason === undefined || shutdown.started) return current;
  console.log(`[peertube] ${reason}: taking the services over before PeerTube starts`);
  services = undefined;
  servicesStart = restart();
  const next = await servicesStart;
  if (next.pgSocketDir !== current.pgSocketDir || next.redisSocket !== current.redisSocket) {
    await next.stop();
    throw new Error(`the services moved to ${next.pgSocketDir}`);
  }
  return next;
}
function watchServices(current: Services, restart: () => Promise<Services>) {
  void current.lost.then(async reason => {
    if (shutdown.started) return;
    if (current.owner) {
      console.error(`[peertube] services lost (${reason}); exiting so the runtime restarts the backend`);
      return void await fatalExit();
    }
    console.log(`[peertube] ${reason}: taking the services over`);
    try {
      // Kept where the shutdown finds it: a shutdown meanwhile aborts this start and stops what it returned.
      services = undefined;
      servicesStart = restart();
      const next = await servicesStart;
      if (next.pgSocketDir !== current.pgSocketDir || next.redisSocket !== current.redisSocket) {
        await next.stop();
        throw new Error(`the services moved to ${next.pgSocketDir}`);
      }
      if (shutdown.started) return; // the shutdown stops it (it waits for servicesStart)
      services = next;
      console.log(`[peertube] services taken over (${next.owner ? 'owner' : "reusing another backend's"})`);
      watchServices(next, restart);
    } catch (reasonNotTaken) {
      if (shutdown.started) return;
      console.error(`[peertube] services lost (${reason}) and not taken over: ${(reasonNotTaken as Error).message}`);
      await fatalExit();
    }
  });
}

// Puts process.exit back once PeerTube listens (set by startPeerTube).
let peertubeListening: () => void = () => {};

// Runs upstream's server in this process.
async function startPeerTube(dir: string, state: State, password?: string) {
  if (password) process.env.PT_INITIAL_ROOT_PASSWORD = password;
  serving = undefined; // the setup page's server, closed by now
  // PeerTube does not export its HTTP server: catch it when it listens (after migrations and the installer). The
  // wrapper sits on http.Server.prototype, over whatever listen() is there (the acde-listen preload's, on Bun its own),
  // and turns PeerTube's listen(port, hostname, callback) into a listen on a private socket (a path: the preload
  // passes it through unchanged); the front door pipes the runtime's connections there.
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
      door.setApp(appSocket);
      console.log(`[peertube] PeerTube is listening (${Math.round(performance.now())} ms after the backend started)`);
      void closeStarting();
    });
    this.once('close', () => door.setApp(undefined));
    this.once('error', error => onUncaughtException(error));
    const callback = args.find(a => typeof a === 'function');
    const appSocket = internalSocket(socketDir(), 'app');
    return listen.apply(this, callback ? [appSocket, callback] : [appSocket]);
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

// Loading PeerTube's server (upstream/dist/server.js) blocks the event loop for several seconds (5–8 s in the Dopame OS
// guest): nothing in this process answers meanwhile, neither the front door's timers nor the starting page. A window
// shows nothing until its first answer, so the window's request (it comes within a second or so of the backend's
// start: the first open, or the page that reloaded) gets the starting page first; that page then polls, and its
// request waits through the load and reaches PeerTube.
const FIRST_REQUEST_WAIT_MS = 1500;
const STARTING_ANSWER_MS = 250;
async function beforePeerTubeLoads() {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([door.firstConnection, new Promise(r => { timer = setTimeout(r, FIRST_REQUEST_WAIT_MS); })]);
  clearTimeout(timer);
  door.releaseToStarting();
  await new Promise(r => setTimeout(r, STARTING_ANSWER_MS));
}

// The starting page is not needed once the app listens (connections go there directly from then on).
async function closeStarting() {
  const placeholder = starting;
  starting = undefined;
  await placeholder?.close();
}

async function main() {
  const dir = dataDir();
  mkdirSync(join(dir, 'tmp'), { recursive: true });
  const state = loadState(dir);
  // Listen at once: the runtime gives a backend about 10 s, PeerTube needs PostgreSQL, Valkey and its own boot first.
  // The front door holds the connections meanwhile. If it cannot listen, nothing can serve the window: exit 1.
  door.server.on('error', error => {
    if (door.server.listening) return void console.error('[peertube] front door:', error);
    console.error('[peertube] cannot listen on the runtime\'s socket:', error);
    void fatalExit();
  });
  door.server.listen(PORT, () => console.log(`[peertube] front door listening (holds connections up to ${HOLD_MS} ms)`));
  startingPath = internalSocket(socketDir(), 'starting');
  starting = startingServer(server => server.listen(startingPath));
  startedInTime = startupDeadline(STARTUP_LIMIT_MS, () => {
    if (shutdown.started || serving?.listening) return;
    console.error(`[peertube] neither the setup page nor PeerTube listened within ${STARTUP_LIMIT_MS / 1000} s of the` +
      " backend's start; exiting so the runtime restarts it");
    void shutdown('start timed out', 1);
  });
  starting.setPhase('PostgreSQL / Valkey…');
  const servicesOptions = {
    dataDir: dir, socketDir: socketDir(), pgBin: pgBinDir(), valkeyBin: valkeyBin(),
    pgUser: PG_USER, pgDatabase: PG_DATABASE, pgExtensions: ['pg_trgm', 'unaccent'], stopTimeoutMs: SERVICES_STOP_MS,
    log: (line: string) => console.log(line), signal: startAbort.signal,
  };
  try {
    servicesStart = startServices(servicesOptions);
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

  const restart = () => startServices({ ...servicesOptions, startTimeoutMs: TAKEOVER_LIMIT_MS });
  try {
    services = await ownServices(services, restart);
  } catch (error) {
    if (shutdown.started) return;
    console.error(`[peertube] cannot take the services over: ${(error as Error).message}`);
    return void await fatalExit();
  }
  if (shutdown.started) return;
  watchServices(services, restart);

  // The database decides, not state.json: root exists once PeerTube's installer ran (even if that start ended before
  // it could be recorded), and a flag without users (a data dir whose database was reset) means setup again.
  let hasUsers: boolean;
  try {
    hasUsers = await usersExist(services);
  } catch (error) {
    if (shutdown.started) return;
    console.error(`[peertube] cannot read the users table: ${(error as Error).message}`);
    return void await fatalExit();
  }
  if (hasUsers !== state.adminPasswordSet) {
    state.adminPasswordSet = hasUsers;
    saveState(dir, state);
  }
  if (shutdown.started) return;
  starting?.setPhase('PeerTube…');
  if (hasUsers) {
    await beforePeerTubeLoads();
    if (shutdown.started) return;
    return startPeerTube(dir, state);
  }
  const setupSocket = internalSocket(socketDir(), 'app');
  const setup = serveSetup(setupSocket, password => {
    if (shutdown.started) return; // the window closed meanwhile: do not start PeerTube under the shutdown
    return startPeerTube(dir, state, password);
  });
  serving = setup;
  setup.once('listening', () => {
    startedInTime();
    door.setApp(setupSocket);
    // The starting page stays: it answers what waits too long while the setup page hands over to PeerTube.
  });
  // From the setup page's close until PeerTube listens, connections are held (then the starting page answers them:
  // PeerTube's first start runs its migrations and creates root).
  setup.once('close', () => door.setApp(undefined));
  setup.once('error', error => onUncaughtException(error));
  stopCurrent = async () => { await closeServer(setup, SETUP_DRAIN_MS); };
}

await main();
