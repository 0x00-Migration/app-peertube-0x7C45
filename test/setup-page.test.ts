import { describe, expect, test } from 'bun:test';
import { createServer } from 'node:net';
import { checkPassword, renderSetup, serveSetup } from '../src/backend/setup-page';
import { loadState, saveState } from '../src/backend/state';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;
  await new Promise(r => srv.close(r));
  return port;
}

describe('checkPassword', () => {
  test('follows PeerTube\'s limits', () => {
    expect(checkPassword('1234567').ok).toBe(false);
    expect(checkPassword('12345678').ok).toBe(true);
    expect(checkPassword('密码密码密码密码').ok).toBe(true); // 8 characters, 24 bytes
    expect(checkPassword('x'.repeat(50)).ok).toBe(true);
    expect(checkPassword('x'.repeat(51)).ok).toBe(false);
    expect(checkPassword('密'.repeat(25)).ok).toBe(false); // 75 bytes > bcrypt's 72
    expect(checkPassword(' abcdefgh').ok).toBe(false);
    expect(checkPassword(undefined).ok).toBe(false);
  });
});

describe('setup page', () => {
  test('a form in Chinese and English, no external resources, no placeholders left', () => {
    const html = renderSetup();
    expect(html).toMatch(/<label for="password">密码 \/ Password<\/label>/);
    expect(html).toMatch(/<input id="password"[^>]*type="password"[^>]*minlength="8"/);
    expect(html).toMatch(/<button id="save" type="submit">/);
    expect(html).not.toMatch(/<(script|link|img)[^>]+(src|href)=/);
    expect(html).not.toContain('{{');
  });

  test('rejects a short password, then hands a valid one over and closes', async () => {
    const port = await freePort();
    let got: string | undefined;
    const closed = new Promise<void>(resolve => {
      const server = serveSetup(port, p => { got = p; resolve(); });
      void server;
    });
    await Bun.sleep(100);
    const url = `http://127.0.0.1:${port}`;
    expect((await fetch(url)).headers.get('content-type')).toContain('text/html');
    // A setup page that has accepted nothing tells the polling page so (after a failed first boot)
    const poll = await fetch(`${url}/api/v1/config`);
    expect(poll.status).toBe(409);
    expect(await poll.json()).toEqual({ setup: true });
    const bad = await (await fetch(`${url}/__setup/password`, { method: 'POST', body: '{"password":"short"}' })).json();
    expect(bad.ok).toBe(false);
    expect(bad.zh).toContain('8');
    const good = await (await fetch(`${url}/__setup/password`, { method: 'POST', body: '{"password":"correct horse"}' })).json();
    expect(good).toEqual({ ok: true });
    await closed;
    expect(got).toBe('correct horse');
    await expect(fetch(url)).rejects.toThrow();
  });
});

describe('state.json', () => {
  test('keeps the secret, never a password, 0600; a damaged file is set aside', () => {
    const d = mkdtempSync(join(tmpdir(), 'pt-state-'));
    try {
      const s = loadState(d);
      expect(s.secret).toMatch(/^[0-9a-f]{64}$/);
      expect(s.adminPasswordSet).toBe(false);
      saveState(d, { ...s, adminPasswordSet: true });
      expect(loadState(d)).toEqual({ secret: s.secret, adminPasswordSet: true });
      const file = join(d, 'state.json');
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(Object.keys(JSON.parse(readFileSync(file, 'utf8'))).sort()).toEqual(['adminPasswordSet', 'secret']);
      writeFileSync(file, '{nope');
      const again = loadState(d);
      expect(again.adminPasswordSet).toBe(false);
      expect(again.secret).not.toBe(s.secret);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});
