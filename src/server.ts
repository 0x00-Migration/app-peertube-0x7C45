// Thin backend: starts the bundled PostgreSQL and Valkey, writes PeerTube's configuration into the data directory,
// then runs upstream PeerTube's own built server (upstream/dist/server.js) in this process. On the first start it
// serves the setup page instead, where the user chooses the administrator's password; PeerTube then starts here, on
// the same socket, and creates `root` with that password (PT_INITIAL_ROOT_PASSWORD, read once by its installer).
import { mkdirSync } from 'node:fs';
import { Server as HttpServer } from 'node:http';
import { createRequire } from 'node:module';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { configDir, enforceLocalConfig, writeProductionYaml } from './backend/config';
import { shouldExitOnError } from './backend/fatal';
import {
  clientFixesDir, dataDir, ffmpegBin, ffprobeBin, pgBinDir, socketDir, upstreamRoot, valkeyBin,
} from './backend/paths';
import { startServices, type Services } from './backend/services';
import { fixRuntimeRequests } from './backend/runtime-requests';
import { serveSetup } from './backend/setup-page';
import { closeServer, interceptExit, makeShutdown } from './backend/shutdown';
import { loadState, saveState, type State } from './backend/state';

// The whole shutdown at most SHUTDOWN_LIMIT_MS (the runtime sends SIGKILL 3 s after SIGTERM). PeerTube's own graceful
// shutdown gets PEERTUBE_STOP_MS of it (it cuts open HTTP connections after 2 s by itself), PostgreSQL and Valkey
// the rest (a fast PostgreSQL shutdown takes ~50 ms).
const SHUTDOWN_LIMIT_MS = 2700;
const PEERTUBE_STOP_MS = 1900;
const SETUP_DRAIN_MS = 500;
const PORT = Number(process.env.PORT) || 3000;

let services: Services | undefined;
// What serves now: the setup page, then PeerTube. Replaced as the backend moves from one to the other.
let stopCurrent: () => Promise<void> = async () => {};

const shutdown = makeShutdown({
  stop: async () => {
    await stopCurrent();
    await services?.stop();
  },
  limitMs: SHUTDOWN_LIMIT_MS,
});

// The HTTP server that serves now (setup page or PeerTube's). Once it listens, errors are logged and never exit: a
// crash loop would make the runtime stop restarting the backend (4 crashes a minute). Before that nothing can serve
// the window, so the process exits and the runtime restarts it.
let serving: { listening: boolean } | undefined;

function onUncaughtException(error: unknown) {
  console.error('[peertube] uncaught exception:', error);
  if (shouldExitOnError(serving)) {
    console.error('[peertube] not listening yet: exiting so the runtime restarts the backend');
    process.exit(1);
  }
}

process.on('unhandledRejection', reason => console.error('[peertube] unhandled rejection:', reason));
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
  const pg = createRequire(join(upstreamRoot(), 'package.json'))('pg') as {
    Client: new (c: object) => { connect(): Promise<void>; query(q: string): Promise<{ rows: unknown[] }>; end(): Promise<void> };
  };
  const client = new pg.Client({ host: s.pgSocketDir, port: s.pgPort, user: 'peertube', database: 'peertube_prod' });
  await client.connect();
  try {
    const { rows } = await client.query(`SELECT to_regclass('public."user"') IS NOT NULL AS t`);
    if (!(rows[0] as { t: boolean }).t) return false;
    return (await client.query('SELECT 1 FROM "user" LIMIT 1')).rows.length > 0;
  } finally {
    await client.end().catch(() => {});
  }
}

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
      console.log('[peertube] PeerTube is listening');
    });
    this.once('error', error => onUncaughtException(error));
    return listen.apply(this, args);
  };

  let peertubeSignal: Listener | undefined;
  stopCurrent = async () => {
    if (!peertubeSignal) {
      if (serving) await closeServer(serving as unknown as HttpServer, SETUP_DRAIN_MS);
      return;
    }
    // PeerTube's graceful shutdown ends with process.exit(0): wait for that call instead of letting it end us.
    const hook = interceptExit();
    try {
      peertubeSignal('SIGTERM');
      const done = await Promise.race([hook.exited.then(() => true), new Promise(r => setTimeout(r, PEERTUBE_STOP_MS, false))]);
      if (!done) console.log(`[peertube] shutdown: PeerTube still busy after ${PEERTUBE_STOP_MS} ms`);
    } finally {
      hook.restore();
    }
  };

  try {
    // PeerTube registers SIGINT/SIGTERM handlers (its graceful shutdown, which exits the process) and, in its logger,
    // uncaughtException/unhandledRejection handlers that exit on any error. Ours replace them: the shutdown runs
    // PeerTube's handler and then stops the services; errors are logged without ending a running backend.
    const { taken } = await takeNewListeners(['SIGTERM', 'SIGINT', 'uncaughtException', 'unhandledRejection'],
      () => importAtRuntime(upstreamRoot(), 'dist', 'server.js'));
    peertubeSignal = taken.get('SIGTERM')?.[0];
    if (!peertubeSignal) console.error('[peertube] PeerTube registered no SIGTERM handler; shutdown will not drain it');
  } catch (error) {
    console.error('[peertube] failed to load the PeerTube server:', error);
    process.exit(1);
  }
}

async function main() {
  const dir = dataDir();
  mkdirSync(join(dir, 'tmp'), { recursive: true });
  const state = loadState(dir);
  try {
    services = await startServices({
      dataDir: dir, socketDir: socketDir(), pgBin: pgBinDir(), valkeyBin: valkeyBin(),
      pgUser: 'peertube', pgDatabase: 'peertube_prod', pgExtensions: ['pg_trgm', 'unaccent'],
      requireFrom: join(upstreamRoot(), 'package.json'),
    });
  } catch (error) {
    console.error('[peertube] cannot start PostgreSQL / Valkey:', error);
    process.exit(1);
  }
  writeProductionYaml({
    dataDir: dir, pgSocketDir: services.pgSocketDir, redisSocket: services.redisSocket,
    ffmpeg: ffmpegBin(), ffprobe: ffprobeBin(), secret: state.secret, port: PORT, clientFixesDir: clientFixesDir(),
  });
  const reset = enforceLocalConfig(dir);
  if (reset.length) console.log(`[peertube] reset in local-production.json (HLS cannot play here): ${reset.join(', ')}`);
  Object.assign(process.env, peertubeEnv(dir));

  if (state.adminPasswordSet) return startPeerTube(dir, state);
  if (await usersExist(services)) {
    // root was created by an earlier start that ended before it could record so
    state.adminPasswordSet = true;
    saveState(dir, state);
    return startPeerTube(dir, state);
  }
  const setup = serveSetup(PORT, password => startPeerTube(dir, state, password));
  serving = setup;
  setup.once('error', error => onUncaughtException(error));
  stopCurrent = async () => { await closeServer(setup, SETUP_DRAIN_MS); };
}

await main();
