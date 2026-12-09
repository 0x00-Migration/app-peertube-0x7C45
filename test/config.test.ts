import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  enforceLocalConfig, productionYaml, STORAGE_DIRS, writeProductionYaml, type ConfigOptions,
} from '../src/backend/config';
import { upstreamRoot } from '../src/backend/paths';

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'pt-cfg-'));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function opts(dataDir: string, extra: Partial<ConfigOptions> = {}): ConfigOptions {
  return {
    dataDir, pgSocketDir: '/run/user/1000/acde/1/peertube', redisSocket: '/run/user/1000/acde/1/peertube/redis.sock',
    ffmpeg: '/x/ffmpeg', ffprobe: '/x/ffprobe', secret: 'a'.repeat(64), port: 3000, ...extra,
  };
}

// Parsed with the YAML library upstream's config module uses.
const yamlLib = existsSync(join(upstreamRoot(), 'node_modules', 'js-yaml'))
  ? createRequire(join(upstreamRoot(), 'package.json'))('js-yaml') as { load(s: string): any }
  : undefined;
const parse = (s: string) => (yamlLib ? yamlLib.load(s) : Bun.YAML.parse(s)) as any;

describe('production.yaml', () => {
  const data = '/data/peertube';
  const fixes = tmp();
  writeFileSync(join(fixes, '10-b.js'), 'window.b = 2;');
  writeFileSync(join(fixes, '00-a.js'), 'window.a = "it\'s \\n";');
  writeFileSync(join(fixes, '00-a.css'), '.x { color: red }');
  const cfg = parse(productionYaml(opts(data, { clientFixesDir: fixes })));

  test('webserver is http://acde.local:80, listening on the given port', () => {
    expect(cfg.webserver).toEqual({ https: false, hostname: 'acde.local', port: 80 });
    expect(cfg.listen.port).toBe(3000);
  });

  test('no proxy is trusted (X-Forwarded-For from the page is ignored)', () => {
    expect(cfg.trust_proxy).toEqual([]);
  });

  test('database and redis on the unix sockets', () => {
    expect(cfg.database.hostname).toBe('/run/user/1000/acde/1/peertube');
    expect(cfg.database.port).toBe(5432);
    expect(cfg.database.username).toBe('peertube');
    expect(cfg.database.suffix).toBe('_prod');
    expect(cfg.redis.socket).toBe('/run/user/1000/acde/1/peertube/redis.sock');
  });

  test('every storage path is absolute under the data dir', () => {
    expect(Object.keys(cfg.storage).sort()).toEqual(Object.keys(STORAGE_DIRS).sort());
    for (const p of Object.values(cfg.storage) as string[]) expect(p.startsWith(`${data}/storage/`)).toBe(true);
  });

  test('every storage key of upstream default.yaml is covered', () => {
    const def = parse(readFileSync(join(upstreamRoot(), 'config', 'default.yaml'), 'utf8'));
    expect(Object.keys(STORAGE_DIRS).sort()).toEqual(Object.keys(def.storage).sort());
  });

  test('web videos on, HLS and live off', () => {
    expect(cfg.transcoding.enabled).toBe(true);
    expect(cfg.transcoding.web_videos.enabled).toBe(true);
    expect(cfg.transcoding.hls.enabled).toBe(false);
    expect(cfg.live.enabled).toBe(false);
  });

  test('tracker, geo_ip, version check, plugin index, remote search, imports, federation off', () => {
    expect(cfg.tracker.enabled).toBe(false);
    expect(cfg.geo_ip.enabled).toBe(false);
    expect(cfg.peertube.check_latest_version.enabled).toBe(false);
    expect(cfg.plugins.index.enabled).toBe(false);
    expect(cfg.search.remote_uri.users).toBe(false);
    expect(cfg.search.search_index.enabled).toBe(false);
    expect(cfg.import.videos.http.enabled).toBe(false);
    expect(cfg.import.videos.torrent.enabled).toBe(false);
    expect(cfg.federation.enabled).toBe(false);
    expect(cfg.followings.instance.auto_follow_index.enabled).toBe(false);
    expect(cfg.defaults.p2p.webapp.enabled).toBe(false);
  });

  test('customizations carry the client fixes in file-name order, intact', () => {
    const js: string = cfg.instance.customizations.javascript;
    expect(js).toContain('window.a = "it\'s \\n";');
    expect(js.indexOf('window.a')).toBeLessThan(js.indexOf('window.b'));
    expect(cfg.instance.customizations.css).toContain('.x { color: red }');
  });

  test('the shipped client fixes are injected', () => {
    const shipped = parse(productionYaml(opts(data, { clientFixesDir: join(import.meta.dir, '..', 'src', 'client-fixes') })));
    expect(shipped.instance.customizations.javascript).toContain('dataset.dopame');
  });

  test('writeProductionYaml writes the file 0600 and creates the storage dirs', () => {
    const d = tmp();
    const file = writeProductionYaml(opts(d));
    expect(file).toBe(join(d, 'config', 'production.yaml'));
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(existsSync(join(d, 'storage', 'web-videos'))).toBe(true);
    expect(parse(readFileSync(file, 'utf8')).secrets.peertube).toBe('a'.repeat(64));
  });
});

describe('enforceLocalConfig', () => {
  test('turns HLS back off and keeps the admin\'s other settings', () => {
    const d = tmp();
    mkdirSync(join(d, 'config'));
    const file = join(d, 'config', 'local-production.json');
    writeFileSync(file, JSON.stringify({
      instance: { name: 'Mine' },
      transcoding: { enabled: true, hls: { enabled: true }, web_videos: { enabled: false } },
    }));
    expect(enforceLocalConfig(d).sort()).toEqual(['transcoding.hls.enabled', 'transcoding.web_videos.enabled']);
    const after = JSON.parse(readFileSync(file, 'utf8'));
    expect(after.instance.name).toBe('Mine');
    expect(after.transcoding.hls.enabled).toBe(false);
    expect(after.transcoding.web_videos.enabled).toBe(true);
    expect(enforceLocalConfig(d)).toEqual([]);
  });

  test('no file, nothing to do', () => {
    expect(enforceLocalConfig(tmp())).toEqual([]);
  });
});
