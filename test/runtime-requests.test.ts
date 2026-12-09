import { expect, test } from 'bun:test';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmSync } from 'node:fs';
import { fixRuntimeRequests } from '../src/backend/runtime-requests';

test('requests over a unix socket get a loopback peer and the page\'s host', async () => {
  const sock = join(tmpdir(), `pt-rr-${process.pid}.sock`);
  rmSync(sock, { force: true });
  const server = createServer((req, res) => {
    res.end(JSON.stringify({ host: req.headers.host, ip: req.socket.remoteAddress }));
  });
  fixRuntimeRequests(server);
  await new Promise<void>(r => server.listen(sock, r));
  try {
    const local = await (await fetch('http://localhost:3000/x', { unix: sock } as RequestInit)).json();
    expect(local).toEqual({ host: 'acde.local', ip: '127.0.0.1' });
    const other = await (await fetch('http://example.org/x', { unix: sock } as RequestInit)).json();
    expect(other.host).toBe('example.org');
  } finally {
    server.close();
    rmSync(sock, { force: true });
  }
});
