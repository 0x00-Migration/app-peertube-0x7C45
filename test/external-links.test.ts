// src/client-fixes/head/50-external-links.js run against a minimal page: which clicks it takes, and that a failing
// fallback (no acde:open here, and a window.open that throws) ends in a warning, not an unhandled error.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const source = readFileSync(join(import.meta.dir, '../src/client-fixes/head/50-external-links.js'), 'utf8');

function load(userAgent = 'Mozilla/5.0 acde/1.1.1') {
  const listeners: Record<string, (e: any) => void> = {};
  const opened: string[] = [];
  const warnings: string[] = [];
  const win: any = { open: (url: string) => { opened.push(url); throw new Error('window.openUrl is not supported'); } };
  const nativeOpen = win.open;
  const doc = { addEventListener: (type: string, f: (e: any) => void) => { listeners[type] = f; } };
  const location = { href: 'http://acde.local/w/abc', origin: 'http://acde.local' };
  new Function('navigator', 'window', 'document', 'location', 'console', source)(
    { userAgent }, win, doc, location, { warn: (m: string) => warnings.push(m) });
  return { listeners, opened, warnings, win, nativeOpen };
}

function click(href: string, init: Record<string, unknown> = {}) {
  const a = { href, hasAttribute: (n: string) => n === 'download' && Boolean(init.download) };
  return {
    button: 0, defaultPrevented: false, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, prevented: false,
    target: { closest: () => a }, preventDefault() { this.prevented = true; }, ...init,
  };
}

const settle = () => new Promise(resolve => setTimeout(resolve, 20));

describe('50-external-links.js', () => {
  test('outside the page runtime it does nothing', () => {
    const { listeners, win, nativeOpen } = load('Mozilla/5.0 Firefox/130');
    expect(Object.keys(listeners)).toEqual([]);
    expect(win.open).toBe(nativeOpen);
  });

  test('a left click on another site is taken; the failing fallback only warns', async () => {
    const { listeners, opened, warnings } = load();
    const e = click('https://joinpeertube.org/');
    listeners.click(e);
    expect(e.prevented).toBe(true);
    await settle();
    expect(opened).toEqual(['https://joinpeertube.org/']);
    expect(warnings.join('\n')).toContain('window.open could not open https://joinpeertube.org/');
  });

  test('a middle click (auxclick) on another site is taken too', () => {
    const { listeners } = load();
    const e = click('https://docs.joinpeertube.org/', { button: 1 });
    listeners.auxclick(e);
    expect(e.prevented).toBe(true);
  });

  test('own links, downloads, modifier clicks, cancelled clicks and other buttons are left alone', () => {
    const { listeners } = load();
    const cases = [
      ['click', click('/videos/browse')], ['click', click('http://acde.local/w/x')],
      ['click', click('https://example.org/f', { download: true })], ['click', click('https://example.org/', { ctrlKey: true })],
      ['click', click('https://example.org/', { defaultPrevented: true })], ['click', click('https://example.org/', { button: 1 })],
      ['auxclick', click('https://example.org/', { button: 2 })], ['auxclick', click('/videos/browse', { button: 1 })],
    ] as const;
    for (const [type, e] of cases) {
      listeners[type](e);
      expect(e.prevented).toBe(false);
    }
  });

  test('mailto: is taken', async () => {
    const { listeners, opened } = load();
    const e = click('mailto:someone@example.org');
    listeners.click(e);
    expect(e.prevented).toBe(true);
    await settle();
    expect(opened).toEqual(['mailto:someone@example.org']);
  });

  test('window.open of another site is taken, of the app goes through', async () => {
    const { win, opened } = load();
    expect(win.open('https://example.org/')).toBeNull();
    expect(opened).toEqual([]); // not synchronously: through acde:open first
    await settle();
    expect(opened).toEqual(['https://example.org/']);
    expect(() => win.open('/videos/browse')).toThrow('not supported'); // the runtime's own window.open
  });
});
