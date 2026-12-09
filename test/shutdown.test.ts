import { describe, expect, test } from 'bun:test';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { closeServer, guardExit, interceptExit, makeShutdown } from '../src/backend/shutdown';

describe('closeServer', () => {
  test('waits for a request in flight, then resolves drained', async () => {
    let finished = false;
    const server = createServer((_req, res) => setTimeout(() => { finished = true; res.end('ok'); }, 150));
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    const answer = new Promise<string>((resolve, reject) => {
      request({ port, host: '127.0.0.1', path: '/' }, res => {
        let body = '';
        res.on('data', c => { body += c; });
        res.on('end', () => resolve(body));
      }).on('error', reject).end();
    });
    await new Promise(r => setTimeout(r, 30)); // the request has arrived
    const result = await closeServer(server, 2000);
    expect(result).toBe('drained');
    expect(finished).toBe(true);
    expect(await answer).toBe('ok');
  });

  test('cuts connections still busy after the grace period', async () => {
    const server = createServer(() => { /* never answers */ });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    const failed = new Promise<boolean>(resolve => {
      request({ port, host: '127.0.0.1', path: '/' }, () => resolve(false)).on('error', () => resolve(true)).end();
    });
    await new Promise(r => setTimeout(r, 30));
    const started = Date.now();
    expect(await closeServer(server, 100)).toBe('cut');
    expect(Date.now() - started).toBeLessThan(1000);
    expect(await failed).toBe(true);
  });
});

describe('interceptExit', () => {
  test('turns exit() into a promise until restored', async () => {
    const calls: number[] = [];
    const proc = { exit: (code?: number) => { calls.push(code ?? 0); } };
    const hook = interceptExit(proc);
    proc.exit(0);
    expect(await hook.exited).toBe(0);
    expect(calls).toEqual([]);
    hook.restore();
    proc.exit(3);
    expect(calls).toEqual([3]);
  });
});

describe('makeShutdown', () => {
  test('stops once, logs a clean shutdown and exits 0', async () => {
    const lines: string[] = [];
    const codes: number[] = [];
    let stops = 0;
    const shutdown = makeShutdown({
      stop: async () => { stops++; }, limitMs: 1000, log: l => lines.push(l), exit: c => codes.push(c),
    });
    expect(shutdown.started).toBe(false);
    await Promise.all([shutdown('SIGTERM'), shutdown('SIGINT')]);
    expect(shutdown.started).toBe(true);
    expect(stops).toBe(1);
    expect(codes).toEqual([0]);
    expect(lines).toEqual(['[peertube] SIGTERM: shutting down', '[peertube] shut down cleanly']);
  });

  test('exits with the code asked for (a start that timed out), after the same clean stop', async () => {
    const codes: number[] = [];
    let stops = 0;
    const shutdown = makeShutdown({ stop: async () => { stops++; }, limitMs: 1000, log: () => {}, exit: c => codes.push(c) });
    await shutdown('start timed out', 1);
    await shutdown('SIGTERM');
    expect(stops).toBe(1);
    expect(codes).toEqual([1]);
  });

  test('exits 0 at the limit when stop hangs, and when stop fails', async () => {
    const codes: number[] = [];
    const lines: string[] = [];
    await makeShutdown({ stop: () => new Promise(() => {}), limitMs: 50, log: l => lines.push(l), exit: c => codes.push(c) })('SIGTERM');
    await makeShutdown({ stop: async () => { throw new Error('boom'); }, limitMs: 50, log: l => lines.push(l), exit: c => codes.push(c) })('SIGTERM');
    expect(codes).toEqual([0, 0]);
    expect(lines[1]).toContain('still busy after 50 ms');
    expect(lines[3]).toContain('boom');
  });
});

describe('guardExit', () => {
  test('a non-zero exit while active goes to fatal; exit(0) and later exits pass through', () => {
    const calls: Array<number | string | undefined> = [];
    const fatal: Array<number | string> = [];
    let active = true;
    const proc = { exit: (code?: number | string) => { calls.push(code); } };
    const guard = guardExit(() => active, code => fatal.push(code), proc);
    proc.exit(-1);
    proc.exit('2');
    expect(fatal).toEqual([-1, '2']);
    expect(calls).toEqual([]);
    proc.exit(0);
    proc.exit();
    expect(calls).toEqual([0, undefined]);
    active = false;
    proc.exit(1);
    expect(calls).toEqual([0, undefined, 1]);
    guard.restore();
    proc.exit(5);
    expect(calls).toEqual([0, undefined, 1, 5]);
    expect(fatal).toEqual([-1, '2']);
  });

  test('restore() leaves an exit installed later (interceptExit of the shutdown) in place', async () => {
    const proc = { exit: (_code?: number | string): unknown => undefined };
    const guard = guardExit(() => true, () => {}, proc);
    const hook = interceptExit(proc as { exit: (code?: number) => unknown });
    guard.restore();
    proc.exit(0);
    expect(await hook.exited).toBe(0);
  });
});
