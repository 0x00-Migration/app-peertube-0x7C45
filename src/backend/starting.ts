// A placeholder server for the seconds before PeerTube (or the setup page) listens. The runtime opens the window as
// soon as the backend starts and waits only about 10 s for it to listen (found by the Misskey migration: later, the
// window shows "http://acde.local/: Failed to fetch" and stays there). PeerTube's start (PostgreSQL, Valkey, then its
// own boot) took 4–8 s to listen in the quality runs and up to 15 s on a first start under load, so the backend
// listens at once with this server: pages get a small "starting" page that reloads itself once PeerTube answers, API
// calls a 503, WebSocket upgrades are refused. When PeerTube (or the setup page) is about to listen, this server
// closes and the next one takes the same socket.
import http from 'node:http';
import type { Socket } from 'node:net';

export const STARTING_MARKER = 'acde-peertube-starting';

export const STARTING_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>PeerTube</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
html,body{height:100%;margin:0}
body{display:flex;align-items:center;justify-content:center;font:15px/1.6 system-ui,sans-serif;background:#f7f7f5;color:#333}
@media (prefers-color-scheme: dark){body{background:#1f2124;color:#ddd}}
main{text-align:center;padding:24px}
h1{font-size:20px;font-weight:600;margin:0 0 8px}
p{margin:0;opacity:.75}
</style></head>
<body><main id="${STARTING_MARKER}">
<h1>PeerTube 正在启动… / PeerTube is starting…</h1>
<p>数据库和服务启动需要几秒钟。 / Its database and services take a few seconds to start.</p>
</main>
<script>
// Reload only once the next server answers (not this placeholder's 503): a request that fails meanwhile (the moment
// the socket passes on) is tried again, instead of a reload landing on the runtime's error page.
(function poll() {
  setTimeout(function () {
    fetch('/api/v1/config', { cache: 'no-store' })
      .then(function (r) { if (r.status === 503) poll(); else location.reload(); }, poll);
  }, 500);
})();
</script>
</body></html>
`;

export interface StartingServer {
  readonly server: http.Server;
  // Stops listening and ends every connection; resolves once the socket is free.
  close(): Promise<void>;
}

// Serves the starting page; `listen` gets the server (src/server.ts: server.listen(PORT), which the runtime's preload
// turns into its unix socket).
export function startingServer(listen: (server: http.Server) => void): StartingServer {
  const sockets = new Set<Socket>();
  const server = http.createServer((req, res) => {
    const wantsPage = (req.method === 'GET' || req.method === 'HEAD') && !req.url?.startsWith('/api/')
      && /text\/html|\*\/\*/.test(req.headers.accept ?? '*/*');
    if (wantsPage) {
      res.writeHead(503, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'retry-after': '1' });
      res.end(req.method === 'HEAD' ? undefined : STARTING_HTML);
    } else {
      res.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store', 'retry-after': '1' });
      res.end(JSON.stringify({ error: 'starting' }));
    }
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.on('upgrade', (_req, socket: Socket) => socket.destroy());
  // A failed bind only costs the placeholder: the setup page or PeerTube still binds (and reports its own errors).
  let failed = false;
  server.on('error', error => {
    failed = true;
    console.log(`[peertube] starting page not served: ${error.message}`);
  });
  listen(server);
  let closed: Promise<void> | undefined;
  return {
    server,
    close: () => closed ??= new Promise<void>(resolve => {
      const stop = () => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
      };
      if (server.listening) return stop();
      if (failed) return resolve();
      // Still binding: close once it listens (or give up if binding failed).
      server.once('listening', stop);
      server.once('error', () => resolve());
    }),
  };
}
