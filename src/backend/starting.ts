// A placeholder for the seconds before PeerTube (or the setup page) listens. It is served on a private socket of its
// own; the front door (front-door.ts) pipes a connection here only after holding it for a while without the app
// listening (a first start: PostgreSQL, Valkey, then PeerTube's own boot; 4–8 s on a restart, longer on a first start
// under load). Pages get a small "starting" page that loads the app's page once the app answers, API calls a 503,
// WebSocket upgrades are refused. Every answer closes its connection, so the page's next request comes through the
// front door again (and reaches the app as soon as it listens).
//
// The page loads the app with location.replace(location.href), not location.reload(): on Dopame OS a reload stops
// the window's backend and starts a new one (runtime-compat notes §8), a navigation does not.
//
// The page never waits silently: when the phase has not changed and nothing else has answered for NO_PROGRESS_MS (or
// the backend cannot be reached: it exited and the runtime restarts it), it says so. src/server.ts also gives the
// whole start a deadline.
import http from 'node:http';
import type { Socket } from 'node:net';
import { actionsScript } from './actions-script';

export const STARTING_MARKER = 'acde-peertube-starting';
// The page shows its "taking longer than expected" notice after this long without progress.
export const NO_PROGRESS_MS = 60_000;

export const STARTING_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>PeerTube</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
html,body{height:100%;margin:0}
body{display:flex;align-items:center;justify-content:center;font:15px/1.6 system-ui,sans-serif;background:#f7f7f5;color:#333}
@media (prefers-color-scheme: dark){body{background:#1f2124;color:#ddd}}
main{text-align:center;padding:24px;max-width:640px}
h1{font-size:20px;font-weight:600;margin:0 0 8px}
p{margin:0 0 4px;opacity:.75}
#slow{display:none;margin-top:16px;opacity:1;color:#b45309}
</style>
${actionsScript('starting')}
</head>
<body><main id="${STARTING_MARKER}">
<h1>PeerTube 正在启动… / PeerTube is starting…</h1>
<p>数据库和服务启动需要几秒钟。 / Its database and services take a few seconds to start.</p>
<p id="phase"></p>
<p id="actions" role="status"></p>
<p id="slow">启动比预期慢。如果一直没有完成，请退出 PeerTube 再打开。 / This is taking longer than expected. If it does not finish, quit PeerTube and open it again.</p>
</main>
<script>
// Load the app's page only once the app answers (not this placeholder's 503): a request that fails meanwhile (a
// backend the runtime is restarting) is tried again, instead of a navigation landing on the runtime's error page.
// A navigation, not a reload: a reload would restart the backend on Dopame OS.
// No new phase for ${NO_PROGRESS_MS / 1000} s (or no answer for as long): the notice shows; a new
// phase hides it again.
(function () {
  var phase = null, changed = Date.now();
  function show(text) {
    if (text !== phase) { phase = text; changed = Date.now(); document.getElementById('phase').textContent = text; }
    document.getElementById('slow').style.display = Date.now() - changed > ${NO_PROGRESS_MS} ? 'block' : 'none';
  }
  // An action of the app (60-actions.js) that started it runs on this page once PeerTube answers: the page waits for
  // it before loading PeerTube's (a navigation would end the call), and says so.
  function load() {
    var a = window.__dopameActions;
    if (a && a.busy() > 0) {
      document.getElementById('actions').textContent = '正在处理助手的请求… / Working on a request from the assistant…';
      return setTimeout(load, 300);
    }
    location.replace(location.href);
  }
  (function poll() {
    setTimeout(function () {
      fetch('/api/v1/config', { cache: 'no-store' })
        .then(function (r) {
          if (r.ok || r.status === 409) return load();
          if (r.status !== 503) return poll();
          return r.json().then(function (j) { show((j && j.phase) || ''); }, function () { show(phase); }).then(poll);
        }, function () { show(phase); poll(); });
    }, 500);
  })();
})();
</script>
</body></html>
`;

export interface StartingServer {
  readonly server: http.Server;
  // What the backend is doing now, shown on the page (e.g. "PostgreSQL / Valkey…").
  setPhase(text: string): void;
  // Stops listening and ends every connection; resolves once it no longer listens.
  close(): Promise<void>;
}

// Serves the starting page; `listen` gets the server (src/server.ts: server.listen(<its private socket>)).
export function startingServer(listen: (server: http.Server) => void): StartingServer {
  const sockets = new Set<Socket>();
  let phase = '';
  const server = http.createServer((req, res) => {
    const wantsPage = (req.method === 'GET' || req.method === 'HEAD') && !req.url?.startsWith('/api/')
      && /text\/html|\*\/\*/.test(req.headers.accept ?? '*/*');
    if (wantsPage) {
      res.writeHead(503, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'retry-after': '1', connection: 'close' });
      res.end(req.method === 'HEAD' ? undefined : STARTING_HTML);
    } else {
      res.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store', 'retry-after': '1', connection: 'close' });
      res.end(JSON.stringify({ error: 'starting', phase }));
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
    setPhase: text => {
      phase = text;
    },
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

// Calls onTimeout once after limitMs unless cancelled (src/server.ts: neither the setup page nor PeerTube listened in
// time). Returns the cancel function; the timer does not keep the process alive.
export function startupDeadline(limitMs: number, onTimeout: () => void): () => void {
  const timer = setTimeout(onTimeout, limitMs);
  (timer as { unref?: () => void }).unref?.();
  return () => clearTimeout(timer);
}
