import { afterEach, describe, expect, test } from 'bun:test';
import http from 'node:http';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NO_PROGRESS_MS, STARTING_HTML, STARTING_MARKER, startingServer, startupDeadline, type StartingServer } from '../src/backend/starting';

let dir = '';
let running: StartingServer | undefined;

afterEach(async () => {
  await running?.close();
  running = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function start(): { sock: string; s: StartingServer } {
  dir = mkdtempSync(join(tmpdir(), 'pt-starting-'));
  const sock = join(dir, '3000.sock');
  running = startingServer(server => server.listen(sock));
  return { sock, s: running };
}

async function listening(s: StartingServer) {
  if (!s.server.listening) await new Promise(r => s.server.once('listening', r));
}

describe('starting server', () => {
  test('answers pages with the self-reloading starting page and the API with 503', async () => {
    const { sock, s } = start();
    await listening(s);
    const page = await fetch('http://acde.local/', { unix: sock, headers: { accept: 'text/html' } } as RequestInit);
    expect(page.status).toBe(503);
    // Each answer closes its connection: the page's next request goes through the front door again.
    expect(page.headers.get('connection')).toBe('close');
    const html = await page.text();
    expect(html).toContain(STARTING_MARKER);
    expect(html).toContain('location.replace(location.href)');
    expect(html).not.toContain('location.reload()');
    // It reloads only once /api/v1/config answers with something other than this placeholder's 503.
    expect(html).toContain("fetch('/api/v1/config'");
    const apiRes = await fetch('http://acde.local/api/v1/config', { unix: sock } as RequestInit);
    expect(apiRes.status).toBe(503);
    expect(await apiRes.json()).toEqual({ error: 'starting', phase: '' });
    s.setPhase('PostgreSQL / Valkey…');
    const later = await fetch('http://acde.local/api/v1/config', { unix: sock } as RequestInit);
    expect(await later.json()).toEqual({ error: 'starting', phase: 'PostgreSQL / Valkey…' });
    const head = await fetch('http://acde.local/videos/browse', { unix: sock, method: 'HEAD' } as RequestInit);
    expect(head.status).toBe(503);
  });

  test('the page shows the phase, and a notice after a while without progress that a new phase hides', () => {
    expect(STARTING_HTML).toContain('id="phase"');
    expect(STARTING_HTML).toContain('id="slow"');
    expect(STARTING_HTML).toContain(`Date.now() - changed > ${NO_PROGRESS_MS} ? 'block' : 'none'`);
    expect(STARTING_HTML).toContain('taking longer than expected');
    expect(NO_PROGRESS_MS).toBe(60_000);
  });

  test('a failed bind is no uncaught error and close still resolves', async () => {
    dir = mkdtempSync(join(tmpdir(), 'pt-starting-'));
    const s = startingServer(server => server.listen(join(dir, 'missing', 'x.sock')));
    await new Promise(r => setTimeout(r, 100));
    expect(s.server.listening).toBe(false);
    await s.close();
  });

  test('close frees the socket for the next server, also with a connection open', async () => {
    const { sock, s } = start();
    await listening(s);
    // A keep-alive connection held open.
    const agent = new http.Agent({ keepAlive: true });
    await new Promise<void>((resolve, reject) => {
      http.get({ socketPath: sock, path: '/', agent }, res => { res.resume(); res.on('end', resolve); }).on('error', reject);
    });
    const t0 = Date.now();
    await s.close();
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(existsSync(sock)).toBe(false);
    const next = http.createServer((_req, res) => res.end('peertube'));
    await new Promise<void>(resolve => next.listen(sock, resolve));
    const text = await (await fetch('http://acde.local/', { unix: sock } as RequestInit)).text();
    expect(text).toBe('peertube');
    await new Promise(r => next.close(r));
    agent.destroy();
  });

  test('close before the server listens waits for it and then closes', async () => {
    const { sock, s } = start();
    await s.close();
    expect(s.server.listening).toBe(false);
    expect(existsSync(sock)).toBe(false);
  });
});

describe('startup deadline', () => {
  test('fires once after the limit unless cancelled', async () => {
    let fired = 0;
    startupDeadline(50, () => fired++);
    const cancel = startupDeadline(50, () => fired += 10);
    cancel();
    await new Promise(r => setTimeout(r, 150));
    expect(fired).toBe(1);
  });
});
