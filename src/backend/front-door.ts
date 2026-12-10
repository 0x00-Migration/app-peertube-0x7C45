// The backend's "front door": a raw TCP-level (net.Server) listener on the runtime's socket that never hands that
// socket over. Everything else listens on private unix sockets of its own (internalSocket()): the setup page and
// PeerTube ("the app"), and the starting page. Each connection the runtime opens is piped, byte for byte, to one of
// them, so HTTP keep-alive, uploads and WebSocket / socket.io upgrades pass through unchanged:
//
//   - the app listens                 → piped to the app;
//   - nothing listens yet             → held (not read) until the app listens, then piped to it;
//   - still nothing after holdMs      → piped to the starting page (src/backend/starting.ts), which polls and loads
//                                       the app's page once it answers.
//
// Why: on Dopame OS every window has its own backend (`backend.lifetime: "app"` only applies to host sessions), and a
// page reload (location.reload()) stops it with SIGTERM and starts a new one. With a placeholder that reloads once
// the app answers, every reload restarted the backend, which served the placeholder again: an endless loop (seen in
// the Dopame OS guest, docs/superpowers/notes/2026-12-09-runtime-compat.md §8). Holding the request instead, the page
// that asked (the reload, or the window's first load) gets the app's answer as soon as the app listens.
import net from 'node:net';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

// A unix socket path holds at most 107 bytes on Linux (sun_path is 108 with its NUL).
export const SUN_PATH_MAX = 107;

// A private socket for `name` in `dir` (the runtime's socket directory), or under /tmp, with a name of its own, when
// that path would be too long. A stale socket file in `dir` is removed, so listen() does not fail with EADDRINUSE.
export function internalSocket(dir: string, name: string): string {
  const path = join(dir, `pt-${name}.sock`);
  if (Buffer.byteLength(path) <= SUN_PATH_MAX) {
    rmSync(path, { force: true });
    return path;
  }
  // A name no other process uses (pid and a random part): nothing to remove.
  return join('/tmp', `acde-peertube-${process.pid}-${randomBytes(4).toString('hex')}-${name}.sock`);
}

export interface FrontDoorOptions {
  // How long a connection waits for the app before it goes to the starting page.
  holdMs: number;
  // The starting page's socket, while it serves.
  starting: () => string | undefined;
  log?: (line: string) => void;
}

export interface FrontDoor {
  readonly server: net.Server;
  // Where the app listens now; undefined while nothing does (startup, the setup page handing over to PeerTube).
  // Setting a path pipes every held connection to it.
  setApp(path: string | undefined): void;
  // Resolves when the first connection arrives.
  readonly firstConnection: Promise<void>;
  // Sends every held connection to the starting page now (src/server.ts: before PeerTube's load, which blocks the
  // event loop for seconds, so that no held connection waits through it without an answer).
  releaseToStarting(): void;
  // Connections now held, and piped (for tests and logs).
  counts(): { held: number; piped: number };
  // Stops accepting connections and ends the held ones (shutdown, first step).
  close(): void;
  // Cuts every connection that is still open (shutdown, last step).
  destroyAll(): void;
}

function endThenDestroy(socket: net.Socket) {
  if (socket.destroyed) return;
  if (socket.writableFinished) return void socket.destroy();
  socket.once('finish', () => socket.destroy());
  socket.end();
}

export function frontDoor(options: FrontDoorOptions): FrontDoor {
  const log = options.log ?? (() => {});
  let app: string | undefined;
  let closed = false;
  // Held connections, each with its timer to the starting page.
  const held = new Map<net.Socket, ReturnType<typeof setTimeout>>();
  // Every client connection still open, and the upstream connection of each piped one.
  const clients = new Map<net.Socket, net.Socket | undefined>();
  let arrived!: () => void;
  const firstConnection = new Promise<void>(resolve => { arrived = resolve; });

  const server = net.createServer({ allowHalfOpen: true, pauseOnConnect: true }, client => {
    arrived();
    if (closed) return void client.destroy();
    client.on('error', () => {}); // a reset by the runtime (page closed): the 'close' below cleans up
    clients.set(client, undefined);
    client.once('close', () => {
      clearTimeout(held.get(client));
      held.delete(client);
      clients.get(client)?.destroy();
      clients.delete(client);
    });
    route(client, Date.now());
  });

  function route(client: net.Socket, since: number) {
    if (closed || client.destroyed) return void client.destroy();
    if (app) return pipe(client, app, since, true);
    hold(client, since);
  }

  function hold(client: net.Socket, since: number) {
    const left = options.holdMs - (Date.now() - since);
    if (left <= 0) return toStarting(client);
    held.set(client, setTimeout(() => {
      held.delete(client);
      toStarting(client);
    }, left));
  }

  function toStarting(client: net.Socket) {
    if (closed || client.destroyed) return void client.destroy();
    // The app may have started listening meanwhile: it is the better answer.
    const target = app ?? options.starting();
    if (!target) return void client.destroy();
    pipe(client, target, Date.now(), false);
  }

  // Connects to `path` and pipes both ways. If the target does not accept (it closed between our check and the
  // connect: the setup page handing over, PeerTube shutting down), the connection is held again, unless `retry`
  // is false (the starting page: nothing else would answer, so the client is closed and the page tries again).
  function pipe(client: net.Socket, path: string, since: number, retry: boolean) {
    const upstream = net.connect({ path, allowHalfOpen: true });
    let connected = false;
    clients.set(client, upstream);
    upstream.on('error', error => {
      if (connected || client.destroyed) return void client.destroy();
      upstream.destroy();
      clients.set(client, undefined);
      if (retry && !closed) {
        log(`[front-door] ${path} did not accept (${(error as NodeJS.ErrnoException).code ?? error.message}); holding`);
        return hold(client, since);
      }
      client.destroy();
    });
    upstream.once('connect', () => {
      connected = true;
      if (client.destroyed) return void upstream.destroy();
      client.pipe(upstream);
      upstream.pipe(client);
      // The upstream is done (or failed): what it sent still goes out to the client first, unless it was a reset.
      upstream.once('close', hadError => (hadError ? client.destroy() : endThenDestroy(client)));
    });
  }

  return {
    server,
    setApp(path) {
      app = path;
      if (!path) return;
      for (const [client, timer] of held) {
        clearTimeout(timer);
        held.delete(client);
        pipe(client, path, Date.now(), true);
      }
    },
    firstConnection,
    releaseToStarting() {
      for (const [client, timer] of held) {
        clearTimeout(timer);
        held.delete(client);
        toStarting(client);
      }
    },
    counts: () => ({ held: held.size, piped: [...clients.values()].filter(Boolean).length }),
    close() {
      if (closed) return;
      closed = true;
      server.close();
      for (const [client, timer] of held) {
        clearTimeout(timer);
        client.destroy();
      }
      held.clear();
    },
    destroyAll() {
      for (const [client, upstream] of clients) {
        upstream?.destroy();
        client.destroy();
      }
      clients.clear();
    },
  };
}
