// Inline the page fixes of src/client-fixes/head/ (*.js, *.css, in file-name order) into the <head> of the pages
// PeerTube serves from upstream/client/dist (PAGES: the two locales' index.html and the embed player's page, which the
// "Share → Embed" preview and every <iframe> of a video load). Run by scripts/postinstall.sh
// after web-public.sh; idempotent (rewrites the block between the markers, prints "up to date" when unchanged).
//
// Why not instance.customizations.javascript (src/client-fixes/*.js): the client eval()s that only once Angular has
// booted and loaded the server config, which is too late for fixes that must run before zone.js (the polyfills
// module), and the admin's "Customizations" form replaces it (local-production.json overrides production.yaml).
// A classic inline <script> at the top of <head> runs before every module script and is not editable in the app.
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const BEGIN = '<!-- dopame head fixes: src/client-fixes/head (scripts/head-fixes.ts) -->';
export const END = '<!-- /dopame head fixes -->';

export function headBlock(dir: string): string {
  const files = existsSync(dir) ? readdirSync(dir).sort() : [];
  const read = (ext: string) => files.filter(f => f.endsWith(ext))
    .map(f => `/* ${f} */\n${readFileSync(join(dir, f), 'utf8').trim()}\n`).join('');
  const js = read('.js');
  const css = read('.css');
  for (const [kind, text] of [['script', js], ['style', css]] as const) {
    if (new RegExp(`</${kind}`, 'i').test(text)) throw new Error(`head-fixes: "</${kind}" inside the ${kind} fixes`);
  }
  return [BEGIN, css && `<style>\n${css}</style>`, js && `<script>\n${js}</script>`, END].filter(Boolean).join('\n');
}

// The block goes right after <meta charset>, before the client's scripts; an existing block is replaced.
export function injectHead(html: string, block: string): string {
  const start = html.indexOf(BEGIN);
  if (start >= 0) {
    const end = html.indexOf(END, start);
    if (end < 0) throw new Error('head-fixes: start marker without end marker');
    return html.slice(0, start) + block + html.slice(end + END.length);
  }
  const charset = /<meta charset="[^"]*">/i.exec(html);
  if (!charset) throw new Error('head-fixes: no <meta charset> in the page');
  const at = charset.index + charset[0].length;
  return `${html.slice(0, at)}\n    ${block}${html.slice(at)}`;
}

// The pages of upstream/client/dist that get the block. The embed page needs the same fixes as the app's pages: its
// player is video.js too (fix 10: without it the embed shows a black player).
export const PAGES = ['en-US/index.html', 'zh-Hans-CN/index.html', 'standalone/videos/embed.html'];

if (import.meta.main) {
  const root = join(import.meta.dir, '..');
  const block = headBlock(join(root, 'src/client-fixes/head'));
  for (const page of PAGES) {
    const f = join(root, 'upstream/client/dist', page);
    const html = readFileSync(f, 'utf8');
    const out = injectHead(html, block);
    if (out === html) { console.log(`head-fixes: ${page} up to date`); continue; }
    // Written to a new file and renamed: never a half-written page.
    writeFileSync(`${f}.tmp`, out);
    renameSync(`${f}.tmp`, f);
    console.log(`head-fixes: ${page} updated`);
  }
}
