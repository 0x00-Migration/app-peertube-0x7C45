// PeerTube's configuration for the Dopame app: <dataDir>/config/production.yaml, rewritten on every start (the
// socket directory changes per start). It overrides upstream's config/default.yaml; NODE_CONFIG_DIR lists both.
// Settings changed in PeerTube's admin UI go to <dataDir>/config/local-production.json (PEERTUBE_LOCAL_CONFIG),
// which the config library reads last; enforceLocalConfig() undoes the few changes the app cannot run with.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface ConfigOptions {
  dataDir: string;
  pgSocketDir: string;
  redisSocket: string;
  ffmpeg: string;
  ffprobe: string;
  secret: string; // secrets.peertube (state.json)
  port: number; // what PeerTube listen()s on; the acde-listen preload turns it into <ACDE_APP_SOCKETS>/<port>.sock
  clientFixesDir?: string; // *.js and *.css injected into every page (instance.customizations)
}

// Every key of upstream's `storage:` block, each one a directory under <dataDir>/storage.
export const STORAGE_DIRS: Record<string, string> = {
  tmp: 'tmp', tmp_persistent: 'tmp-persistent', bin: 'bin', avatars: 'avatars', web_videos: 'web-videos',
  streaming_playlists: 'streaming-playlists', original_video_files: 'original-video-files', redundancy: 'redundancy',
  logs: 'logs', previews: 'previews', thumbnails: 'thumbnails', storyboards: 'storyboards', torrents: 'torrents',
  captions: 'captions', cache: 'cache', plugins: 'plugins', well_known: 'well-known', uploads: 'uploads',
  client_overrides: 'client-overrides',
};

export function storagePaths(dataDir: string): Record<string, string> {
  return Object.fromEntries(Object.entries(STORAGE_DIRS).map(([k, v]) => [k, `${join(dataDir, 'storage', v)}/`]));
}

// The client fixes, concatenated in file-name order (src/client-fixes/*.js, *.css).
export function clientFixes(dir: string | undefined): { javascript: string; css: string } {
  const read = (ext: string) => {
    if (!dir || !existsSync(dir)) return '';
    return readdirSync(dir).filter(f => f.endsWith(ext)).sort()
      .map(f => `/* ${f} */\n${readFileSync(join(dir, f), 'utf8').trim()}\n`).join('\n');
  };
  return { javascript: read('.js'), css: read('.css') };
}

// YAML is JSON's superset: values are written as JSON strings, so nothing needs YAML escaping.
function toYaml(value: unknown, indent = ''): string {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return ` ${JSON.stringify(value)}\n`;
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) return ' {}\n';
  return `\n${entries.map(([k, v]) => `${indent}${k}:${toYaml(v, `${indent}  `)}`).join('')}`;
}

export function productionConfig(o: ConfigOptions): Record<string, unknown> {
  const fixes = clientFixes(o.clientFixesDir);
  return {
    listen: { hostname: '127.0.0.1', port: o.port },
    // The page's origin in the Dopame runtime: every URL PeerTube builds (videos, thumbnails, API) is http://acde.local/…
    webserver: { https: false, hostname: 'acde.local', port: 80 },
    secrets: { peertube: o.secret },
    // No proxy in front: PeerTube's peer is the runtime. Trusting loopback would let page JS set X-Forwarded-For.
    trust_proxy: [],
    database: {
      // node-postgres takes a directory as host: the socket <dir>/.s.PGSQL.<port>
      hostname: o.pgSocketDir, port: 5432, ssl: false, suffix: '_prod', username: 'peertube', password: '',
      pool: { max: 5 },
    },
    redis: { hostname: null, port: null, socket: o.redisSocket, auth: null, db: 0 },
    smtp: { hostname: null },
    storage: storagePaths(o.dataDir),
    log: { level: 'info', log_ping_requests: false, log_http_requests: false },
    // Off: everything that reaches other servers or needs P2P / MediaSource (not in the page runtime).
    tracker: { enabled: false },
    geo_ip: { enabled: false },
    peertube: { check_latest_version: { enabled: false } },
    plugins: { index: { enabled: false } },
    federation: { enabled: false },
    webrtc: { stun_servers: [] },
    search: { remote_uri: { users: false, anonymous: false }, search_index: { enabled: false } },
    followings: { instance: { auto_follow_back: { enabled: false }, auto_follow_index: { enabled: false } } },
    import: {
      videos: { http: { enabled: false }, torrent: { enabled: false } }, // webtorrent is not shipped
      video_channel_synchronization: { enabled: false },
    },
    contact_form: { enabled: false }, // no email
    defaults: { p2p: { webapp: { enabled: false }, embed: { enabled: false } } },
    // Web videos (plain MP4, played with <video src>): the page runtime has no MediaSource, which HLS needs.
    transcoding: {
      enabled: true, threads: 2, concurrency: 1,
      web_videos: { enabled: true },
      hls: { enabled: false },
    },
    live: { enabled: false }, // HLS only
    video_studio: { enabled: false },
    video_transcription: { enabled: false },
    admin: { email: 'root@acde.local' },
    instance: { customizations: fixes },
  };
}

export function productionYaml(o: ConfigOptions): string {
  return `# Written by the Dopame app on every start (src/backend/config.ts): edits here are lost.\n${toYaml(productionConfig(o)).trimStart()}`;
}

export function configDir(dataDir: string): string {
  return join(dataDir, 'config');
}

// Writes <dataDir>/config/production.yaml and creates the storage directories; returns the file's path.
export function writeProductionYaml(o: ConfigOptions): string {
  const dir = configDir(o.dataDir);
  mkdirSync(dir, { recursive: true });
  for (const p of Object.values(storagePaths(o.dataDir))) mkdirSync(p, { recursive: true });
  const file = join(dir, 'production.yaml');
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, productionYaml(o), { mode: 0o600 });
  renameSync(tmp, file);
  return file;
}

// The admin UI can turn HLS on, web videos off, or live on: HLS videos cannot be played in the page runtime (no
// MediaSource). Those values are put back in local-production.json at start; the rest of the admin's settings stay.
// Returns what was changed.
export function enforceLocalConfig(dataDir: string): string[] {
  const file = join(configDir(dataDir), 'local-production.json');
  if (!existsSync(file)) return [];
  let cfg: Record<string, any>;
  try {
    cfg = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return [];
  }
  const changed: string[] = [];
  const force = (path: string[], value: unknown) => {
    let node = cfg;
    for (const key of path.slice(0, -1)) {
      if (!node[key] || typeof node[key] !== 'object') return; // not set by the admin: production.yaml applies
      node = node[key];
    }
    const last = path[path.length - 1];
    if (last in node && node[last] !== value) {
      node[last] = value;
      changed.push(path.join('.'));
    }
  };
  force(['transcoding', 'hls', 'enabled'], false);
  force(['transcoding', 'web_videos', 'enabled'], true);
  force(['transcoding', 'enabled'], true);
  force(['live', 'enabled'], false);
  if (changed.length) {
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`);
    renameSync(tmp, file);
  }
  return changed;
}
