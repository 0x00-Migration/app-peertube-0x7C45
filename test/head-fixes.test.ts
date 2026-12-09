import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BEGIN, END, headBlock, injectHead } from '../scripts/head-fixes';

const page = '<!DOCTYPE html>\n<html>\n  <head>\n    <meta charset="UTF-8">\n    <title>x</title>\n' +
  '    <script src="/client/en-US/polyfills.js" type="module"></script>\n  </head>\n</html>\n';

describe('head fixes', () => {
  test('the block goes right after <meta charset>, before every client script', () => {
    const out = injectHead(page, `${BEGIN}\n<script>a</script>\n${END}`);
    expect(out.indexOf(BEGIN)).toBeGreaterThan(out.indexOf('<meta charset'));
    expect(out.indexOf(END)).toBeLessThan(out.indexOf('<title>'));
    expect(out.indexOf(END)).toBeLessThan(out.indexOf('polyfills.js'));
  });

  test('injecting again replaces the block (idempotent)', () => {
    const once = injectHead(page, `${BEGIN}\n<script>a</script>\n${END}`);
    expect(injectHead(once, `${BEGIN}\n<script>a</script>\n${END}`)).toBe(once);
    const changed = injectHead(once, `${BEGIN}\n<script>b</script>\n${END}`);
    expect(changed).toContain('<script>b</script>');
    expect(changed).not.toContain('<script>a</script>');
    expect(changed.split(BEGIN).length).toBe(2);
  });

  test('a page without <meta charset> is refused', () => {
    expect(() => injectHead('<html><head></head></html>', 'x')).toThrow('no <meta charset>');
  });

  test('the block holds the .css files as <style> and the .js files as <script>, in name order', () => {
    const dir = mkdtempSync(join(tmpdir(), 'head-fixes-'));
    writeFileSync(join(dir, '20-b.js'), 'two();');
    writeFileSync(join(dir, '10-a.js'), 'one();');
    writeFileSync(join(dir, '30-c.css'), '.c { color: red }');
    writeFileSync(join(dir, 'notes.txt'), 'ignored');
    const block = headBlock(dir);
    expect(block.startsWith(BEGIN)).toBe(true);
    expect(block.endsWith(END)).toBe(true);
    expect(block).toContain('<style>\n/* 30-c.css */\n.c { color: red }\n</style>');
    expect(block.indexOf('one();')).toBeLessThan(block.indexOf('two();'));
    expect(block).not.toContain('ignored');
  });

  test('a fix that would end its own <script> early is refused', () => {
    const dir = mkdtempSync(join(tmpdir(), 'head-fixes-'));
    writeFileSync(join(dir, '10-a.js'), 'x = "</script>";');
    expect(() => headBlock(dir)).toThrow('</script');
  });

  test('the shipped fixes make a block', () => {
    const block = headBlock(join(import.meta.dir, '../src/client-fixes/head'));
    for (const f of ['10-enumerable-dom-members.js', '20-modal-before.css', '50-external-links.js']) {
      expect(block).toContain(`/* ${f} */`);
    }
    expect(readFileSync(join(import.meta.dir, '../src/client-fixes/head/50-external-links.js'), 'utf8'))
      .toContain("kind: 'open-link'");
  });
});
