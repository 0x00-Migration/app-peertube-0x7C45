import { afterEach, describe, expect, test } from 'bun:test';
import http from 'node:http';
import net from 'node:net';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { frontDoor, internalSocket, SUN_PATH_MAX, type FrontDoor } from '../src/backend/front-door';

let dir = '';
const cleanup: (() => unknown)[] = [];

afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = '';
});

function listen(server: net.Server, path: string): Promise<void> {
  cleanup.push(() => new Promise(r => { server.close(() => r(undefined)); (server as http.Server).closeAllConnections?.(); }));
  return new Promise(resolve => server.listen(path, () => resolve()));
}

function textServer(text: string, headers: Record<string, string> = {}): http.Server {
  return http.createServer((_req, res) => { res.writeHead(200, headers); res.end(text); });
}

async function setup(holdMs: number, withStarting = true): Promise<{ door: FrontDoor; front: string; app: string; starting: string }> {
  dir = mkdtempSync(join(tmpdir(), 'pt-door-'));
  const front = join(dir, '3000.sock');
  const app = join(dir, 'pt-app.sock');
  const starting = join(dir, 'pt-starting.sock');
  if (withStarting) await listen(textServer('starting', { connection: 'close' }), starting);
  const door = frontDoor({ holdMs, starting: () => (withStarting ? starting : undefined) });
  cleanup.push(() => { door.close(); door.destroyAll(); });
  await new Promise<void>(r => door.server.listen(front, () => r()));
  return { door, front, app, starting };
}

const get = (sock: string, path = '/') => fetch(`http://acde.local${path}`, { unix: sock } as RequestInit).then(r => r.text());

describe('front door', () => {
  test('pipes to the app when it listens', async () => {
    const { door, front, app } = await setup(5000);
    await listen(textServer('app'), app);
    door.setApp(app);
    expect(await get(front)).toBe('app');
  });

  test('holds a connection until the app listens, then pipes it there', async () => {
    const { door, front, app } = await setup(5000);
    const t0 = Date.now();
    const answer = get(front);
    await new Promise(r => setTimeout(r, 300));
    expect(door.counts().held).toBe(1);
    await listen(textServer('app'), app);
    door.setApp(app);
    expect(await answer).toBe('app');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(300);
    expect(door.counts().held).toBe(0);
  });

  test('after holdMs without the app, the starting page answers; the next connection reaches the app', async () => {
    const { door, front, app } = await setup(200);
    const t0 = Date.now();
    expect(await get(front)).toBe('starting');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(190);
    await listen(textServer('app'), app);
    door.setApp(app);
    expect(await get(front)).toBe('app');
  });

  test('a target that does not accept (handing over) gets the connection held again', async () => {
    const { door, front, app } = await setup(5000);
    door.setApp(join(dir, 'gone.sock')); // nothing listens there
    const answer = get(front);
    await new Promise(r => setTimeout(r, 200));
    expect(door.counts().held).toBe(1);
    await listen(textServer('app'), app);
    door.setApp(app);
    expect(await answer).toBe('app');
  });

  test('without a starting page a connection held too long is closed', async () => {
    const { front } = await setup(100, false);
    await expect(get(front)).rejects.toThrow();
  });

  test('raw bytes both ways (an upgraded connection), large payloads intact', async () => {
    const { door, front, app } = await setup(5000);
    await listen(net.createServer(s => s.pipe(s)), app); // echo
    door.setApp(app);
    const payload = Buffer.alloc(3 * 1024 * 1024, 7);
    payload.write('hello');
    const got = await new Promise<Buffer>((resolve, reject) => {
      const c = net.connect(front);
      const chunks: Buffer[] = [];
      let n = 0;
      c.on('data', d => { chunks.push(d); n += d.length; if (n >= payload.length) { c.end(); resolve(Buffer.concat(chunks)); } });
      c.on('error', reject);
      c.write(payload);
    });
    expect(got.equals(payload)).toBe(true);
  });

  test('a response is delivered whole when the app closes the connection right after it', async () => {
    const { door, front, app } = await setup(5000);
    const big = 'x'.repeat(2 * 1024 * 1024);
    await listen(textServer(big, { connection: 'close' }), app);
    door.setApp(app);
    expect((await get(front)).length).toBe(big.length);
  });

  test('close ends held connections and refuses new ones', async () => {
    const { door, front } = await setup(5000);
    const answer = get(front);
    await new Promise(r => setTimeout(r, 100));
    door.close();
    await expect(answer).rejects.toThrow();
    await new Promise(r => setTimeout(r, 50));
    await expect(get(front)).rejects.toThrow();
  });

  test('internalSocket: in the socket directory, stale file removed, too long a path moves under /tmp', () => {
    dir = mkdtempSync(join(tmpdir(), 'pt-door-'));
    const stale = join(dir, 'pt-app.sock');
    writeFileSync(stale, '');
    expect(internalSocket(dir, 'app')).toBe(stale);
    expect(existsSync(stale)).toBe(false);
    const long = join(dir, 'x'.repeat(SUN_PATH_MAX));
    const moved = internalSocket(long, 'app');
    expect(moved.startsWith('/tmp/')).toBe(true);
    expect(Buffer.byteLength(moved)).toBeLessThanOrEqual(SUN_PATH_MAX);
  });
});

describe('front door: before a blocking load', () => {
  test('firstConnection resolves on the first connection; releaseToStarting answers held ones at once', async () => {
    const { door, front } = await setup(60_000);
    let first = false;
    void door.firstConnection.then(() => { first = true; });
    expect(first).toBe(false);
    const t0 = Date.now();
    const answer = get(front);
    await door.firstConnection;
    await new Promise(r => setTimeout(r, 50));
    expect(door.counts().held).toBe(1);
    door.releaseToStarting();
    expect(await answer).toBe('starting');
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});
