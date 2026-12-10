// Clean shutdown on SIGTERM / SIGINT. The runtime sends SIGTERM when the app's last window closes and, in sessions
// where a backend lives per window, on every page reload; it sends SIGKILL 3 s later. So: stop accepting connections,
// let PeerTube run its own graceful shutdown (bounded), then stop PostgreSQL and Valkey and exit 0, all well inside
// those 3 s.

// What can be closed: an http.Server (the setup page's or PeerTube's).
export interface ClosableServer {
  close(callback?: (error?: Error) => void): unknown;
  closeIdleConnections?(): void;
  closeAllConnections?(): void;
}

// Stops accepting connections and waits for the open ones to end. Idle keep-alive connections are closed at once;
// connections still busy after graceMs are cut. Resolves to whether everything ended on its own.
export function closeServer(server: ClosableServer, graceMs: number): Promise<'drained' | 'cut'> {
  return new Promise(resolve => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A keep-alive connection whose request finishes after close() stays open, idle, and holds the close: close
    // the idle ones again until everything has ended.
    const sweep = setInterval(() => server.closeIdleConnections?.(), 25);
    server.close(() => {
      clearInterval(sweep);
      if (timer) clearTimeout(timer);
      resolve('drained');
    });
    server.closeIdleConnections?.();
    timer = setTimeout(() => {
      clearInterval(sweep);
      server.closeAllConnections?.();
      resolve('cut');
    }, graceMs);
  });
}

// PeerTube's own SIGTERM/SIGINT handler (server/core/lib/shutdown.ts) closes its HTTP server, job queue, database
// and Redis connections, then calls process.exit(0). Our backend has to stop PostgreSQL and Valkey after that, so
// while it runs process.exit is replaced: the call resolves `exited` instead of ending the process.
export function interceptExit(proc: { exit: (code?: number) => unknown } = process): { exited: Promise<number>; restore(): void } {
  const original = proc.exit;
  let resolve!: (code: number) => void;
  const exited = new Promise<number>(r => { resolve = r; });
  proc.exit = ((code?: number) => { resolve(code ?? 0); }) as typeof proc.exit;
  return { exited, restore: () => { proc.exit = original; } };
}

// While `active()` holds, a non-zero process.exit(code) calls `fatal(code)` instead of ending the process; exit(0)
// and every exit once `active()` is false go to the exit that was there before. Used while PeerTube loads
// (src/server.ts): its startup ends with process.exit(-1) when it fails before listening, which would leave
// PostgreSQL and Valkey running in their own process group. restore() puts the previous exit back, unless something
// (interceptExit) has replaced it since.
export function guardExit(active: () => boolean, fatal: (code: number | string) => void,
  proc: { exit: (code?: number | string) => unknown } = process): { restore(): void } {
  const previous = proc.exit;
  const guarded = (code?: number | string) => {
    if (active() && code !== undefined && Number(code) !== 0) {
      fatal(code);
      return undefined;
    }
    return previous.call(proc, code);
  };
  proc.exit = guarded as typeof proc.exit;
  return { restore: () => { if (proc.exit === guarded) proc.exit = previous; } };
}

export interface ShutdownOptions {
  // Stops what currently serves (the setup page, or PeerTube and the bundled services).
  stop: () => Promise<void>;
  // Hard limit for stop(): exit anyway after it, before the runtime's SIGKILL.
  limitMs: number;
  log?: (line: string) => void;
  exit?: (code: number) => void;
}

// Runs the shutdown once, however many signals arrive. Exit code 0 (also when stop() fails or takes too long: there is
// nothing to restart, and the runtime counts a non-zero exit as a crash), or `code` when the caller asks for a restart
// (src/server.ts: a start that did not finish in time exits 1).
export function makeShutdown(options: ShutdownOptions): { (signal: string, code?: number): Promise<void>; readonly started: boolean } {
  const log = options.log ?? (line => console.log(line));
  const exit = options.exit ?? (code => process.exit(code));
  let started = false;
  const run = async (signal: string, code = 0) => {
    if (started) return;
    started = true;
    log(`[peertube] ${signal}: shutting down`);
    const limit = new Promise<'limit'>(resolve => {
      const timer = setTimeout(() => resolve('limit'), options.limitMs);
      (timer as { unref?: () => void }).unref?.();
    });
    try {
      const result = await Promise.race([options.stop().then(() => 'done' as const), limit]);
      log(result === 'done' ? '[peertube] shut down cleanly' : `[peertube] shutdown still busy after ${options.limitMs} ms; exiting`);
    } catch (error) {
      log(`[peertube] shutdown: ${error instanceof Error ? error.message : String(error)}; exiting`);
    }
    exit(code);
  };
  return Object.defineProperty(run, 'started', { get: () => started }) as typeof run & { readonly started: boolean };
}

// After PeerTube's own graceful shutdown, some of its Redis clients (BullMQ's flow producer) are still open and try to
// reconnect once Valkey has stopped; PeerTube logs each failure as an `error:` entry ("Error in flow producer …
// connect ENOENT …/redis.sock"). Seen in the Dopame OS guest on a reload right after jobs were queued. While the
// services stop that is expected: those entries (winston writes each one to stdout in one write) are counted and summed
// up in one line instead. Only from the shutdown's call on (src/server.ts calls this after PeerTube's own shutdown), and
// only error entries about a failed Redis connection; every other entry is written as before. Returns the function that
// ends the quiet time.
export const PEERTUBE_ERROR_ENTRY = /^\[[^\]]+\] \d{4}-\d\d-\d\d [\d:.]+ error: /;
const REDIS_CONNECTION_FAILED = /(connect (ENOENT|ECONNREFUSED)|Connection is closed)[^\n]*/;
const ABOUT_REDIS = /redis|flow producer|ioredis|bullmq/i;
export function isRedisConnectionError(entry: string): boolean {
  return PEERTUBE_ERROR_ENTRY.test(entry) && REDIS_CONNECTION_FAILED.test(entry) && ABOUT_REDIS.test(entry);
}
export function quietPeerTubeErrors(out: { write: (...a: any[]) => boolean } = process.stdout,
  log: (line: string) => void = line => console.log(line)): () => void {
  const write = out.write;
  let dropped = 0;
  let first = '';
  out.write = function (this: unknown, chunk: unknown, ...rest: unknown[]) {
    const text = typeof chunk === 'string' ? chunk : chunk instanceof Uint8Array ? Buffer.from(chunk).toString() : '';
    if (isRedisConnectionError(text)) {
      if (!dropped++) first = text.split('\n')[0].replace(PEERTUBE_ERROR_ENTRY, '').slice(0, 80);
      return true;
    }
    return (write as (...a: unknown[]) => boolean).call(this, chunk, ...rest);
  };
  return () => {
    out.write = write;
    if (dropped) log(`[peertube] shutdown: ${dropped} Redis connection errors of PeerTube while the services stopped (first: ${first})`);
  };
}
