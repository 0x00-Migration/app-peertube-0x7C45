// The app's actions (src/client-fixes/head/60-actions.js): the declared input schemas match the page's, arguments are
// checked before anything is asked of PeerTube, and the handlers answer clean errors (nobody signed in, the setup page,
// a sign-in that expired) with fake fetch / storage / acde:fs. e2e/actions.e2e.ts calls them in the real runtime.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { actionsScript } from '../src/backend/actions-script';
import { renderSetup } from '../src/backend/setup-page';
import { STARTING_HTML } from '../src/backend/starting';
import { BEGIN, headBlock } from '../scripts/head-fixes';

const ROOT = join(import.meta.dir, '..');
// The file is a classic script (inlined into pages); run as one with a `module` to export its parts to.
const A = (() => {
  const module = { exports: {} as any };
  new Function('module', readFileSync(join(ROOT, 'src/client-fixes/head/60-actions.js'), 'utf8'))(module);
  return module.exports;
})();
const config = Bun.JSONC.parse(readFileSync(join(ROOT, 'acde.config.jsonc'), 'utf8')) as {
  actions: { name: string; description: string; inputSchema: unknown; annotations?: { readOnly?: boolean; destructive?: boolean }; longRunning?: boolean }[];
  capabilities: { fs?: { roots?: string[] } };
};

type Answer = { ok?: true; output?: any; error?: { code: string; message: string } };

// A fake PeerTube: routes "METHOD /path" (query left out) to a function of (url, init) returning [status, body, headers?].
function fakeFetch(routes: Record<string, (url: string, init: RequestInit) => [number, unknown, Record<string, string>?]>) {
  const calls: { method: string; url: string; init: RequestInit }[] = [];
  const fetch = async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET';
    calls.push({ method, url, init });
    const key = `${method} ${url.split('?')[0]}`;
    const route = routes[key];
    if (!route) return new Response(JSON.stringify({ detail: `no route ${key}` }), { status: 404 });
    const [status, body, headers] = route(url, init);
    return new Response(status === 204 || status === 308 ? null : JSON.stringify(body), { status, headers });
  };
  return { fetch, calls };
}

function storage(values: Record<string, string> = {}) {
  const m = new Map(Object.entries(values));
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), map: m };
}

const SIGNED_IN = { access_token: 'at-1', refresh_token: 'rt-1', token_type: 'Bearer' };
const ME = { username: 'root', role: { label: 'Administrator' }, videoChannels: [{ id: 7, name: 'root_channel', displayName: 'Main root channel' }] };
const VIDEO = { id: 12, uuid: '0b5d3c2a-1111-4222-8333-444455556666', shortUUID: 'kA3bC9dEfGhJkLmNpQrStU', name: 'Clip',
  channel: { id: 7, name: 'root_channel', displayName: 'Main root channel' }, account: { name: 'root' },
  privacy: { id: 3, label: 'Private' }, state: { id: 1, label: 'Published' }, duration: 30, views: 0 };

function runner(env: Partial<{ mode: string; storage: unknown; fetch: unknown; fs: unknown }>) {
  let t = 0;
  return A.runner({ mode: 'app', storage: storage(), fs: async () => { throw new Error('no fs'); },
    sleep: async (ms: number) => { t += ms; }, now: () => t, ...env });
}
const call = (progress: unknown[] = []) => ({ signal: new AbortController().signal, progress: (d: number, s?: string) => progress.push([d, s]) });

describe('declarations', () => {
  test('acde.config.jsonc declares exactly the actions the page handles, with the same input schemas', () => {
    expect(config.actions.map(a => a.name).sort()).toEqual(Object.keys(A.SCHEMAS).sort());
    for (const a of config.actions) {
      expect(a.inputSchema).toEqual(A.SCHEMAS[a.name]);
      expect(a.description.length).toBeGreaterThan(40);
      expect(a.annotations?.destructive).toBe(false);
    }
  });

  test('reads are readOnly, writes are not; only upload_video is longRunning', () => {
    const ro = config.actions.filter(a => a.annotations?.readOnly).map(a => a.name).sort();
    expect(ro).toEqual(['get_status', 'get_video', 'list_channels', 'list_comments', 'list_playlists', 'list_videos', 'search_videos']);
    expect(config.actions.filter(a => a.longRunning).map(a => a.name)).toEqual(['upload_video']);
  });

  test('upload_video\'s folders are the shared places the app declares', () => {
    expect(A.SCHEMAS.upload_video.properties.folder.enum).toEqual(config.capabilities.fs?.roots);
  });

  test('every schema is an object schema that refuses unknown arguments', () => {
    for (const s of Object.values(A.SCHEMAS) as { type: string; additionalProperties: boolean }[]) {
      expect(s.type).toBe('object');
      expect(s.additionalProperties).toBe(false);
    }
  });
});

describe('argument checks', () => {
  const S = A.SCHEMAS;
  test.each([
    ['search_videos', {}, 'query: required'],
    ['search_videos', { query: '' }, 'query: at least 1 character(s)'],
    ['search_videos', { query: 'x', count: 51 }, 'count: at most 50'],
    ['search_videos', { query: 'x', count: 2.5 }, 'count: must be an integer'],
    ['list_videos', { scope: 'all' }, 'scope: must be one of recent, mine'],
    ['list_videos', { foo: 1 }, 'foo: unknown argument'],
    ['upload_video', { file: 'a.mp4', privacy: 'secret' }, 'privacy: must be one of public, unlisted, private, internal'],
    ['upload_video', { file: 'a.mp4', name: 'ab' }, 'name: at least 3 character(s)'],
    ['upload_video', { file: 'a.mp4', wait: 'yes' }, 'wait: must be a boolean'],
    ['create_channel', { name: 'Bad Name', displayName: 'x' }, 'name: does not match ^[a-z0-9_]+([a-z0-9_.-]+[a-z0-9_]+)?$'],
    ['create_channel', { name: 'ok' }, 'displayName: required'],
    ['post_comment', { video: '1', text: 'x'.repeat(10001) }, 'text: at most 10000 characters'],
    ['add_to_playlist', { video: '1' }, 'playlist: required'],
  ])('%s %j: %s', (name, args, message) => {
    expect(A.check(S[name], args)).toBe(message);
  });

  test('valid arguments pass; a string counts characters, not UTF-16 units', () => {
    expect(A.check(S.get_status, {})).toBeNull();
    expect(A.check(S.upload_video, { file: 'holiday/clip.mp4', folder: 'downloads', privacy: 'public', wait: false })).toBeNull();
    expect(A.check(S.create_playlist, { name: '😀' })).toBeNull();
    expect(A.check(S.get_status, [])).toBe('arguments: must be a object');
    expect(A.check(S.get_status, null)).toBe('arguments: must be a object');
  });

  test('video references: ids, UUIDs, short UUIDs and watch links', () => {
    expect(A.refOf('12')).toBe('12');
    expect(A.refOf(VIDEO.uuid.toUpperCase())).toBe(VIDEO.uuid);
    expect(A.refOf(VIDEO.shortUUID)).toBe(VIDEO.shortUUID);
    expect(A.refOf(`http://acde.local/w/${VIDEO.shortUUID}?start=10`)).toBe(VIDEO.shortUUID);
    expect(A.refOf(`/videos/watch/${VIDEO.uuid}/`)).toBe(VIDEO.uuid);
    expect(A.refOf('/w/p/kA3bC9dEfGhJkLmNpQrStU')).toBe('kA3bC9dEfGhJkLmNpQrStU');
    expect(A.refOf('../../etc')).toBeNull();
    expect(A.refOf('a b')).toBeNull();
    expect(A.refOf('0OIl0OIl0OIl0OIl0OIl0O')).toBeNull(); // not base58
  });

  test('upload paths stay inside the folder and name a video file', () => {
    expect(A.badFilePath('clip.mp4')).toBeNull();
    expect(A.badFilePath('a/b/My Clip.MKV')).toBeNull();
    expect(A.badFilePath('/home/me/Videos/clip.mp4')).toContain('not an absolute one');
    expect(A.badFilePath('~/clip.mp4')).toContain('not an absolute one');
    expect(A.badFilePath('C:clip.mp4')).toContain('not an absolute one');
    expect(A.badFilePath('../secret.mp4')).toContain('".."');
    expect(A.badFilePath('a//b.mp4')).toContain('empty');
    expect(A.badFilePath('notes.txt')).toContain('not a video file');
    expect(A.badFilePath('a\\b.mp4')).toContain('backslashes');
    expect(A.titleOf('holiday/summer_trip.mp4')).toBe('summer trip');
    expect(A.titleOf('a.mp4')).toBe('Video a');
  });
});

describe('handlers', () => {
  test('invalid arguments are refused before any request', async () => {
    const f = fakeFetch({});
    const r = runner({ fetch: f.fetch, storage: storage(SIGNED_IN) });
    const a: Answer = await r.run('post_comment', { video: '1' }, call());
    expect(a.error).toEqual({ code: 'invalid_arguments', message: 'text: required' });
    expect((await r.run('upload_video', { file: '../x.mp4' }, call())).error.code).toBe('invalid_arguments');
    expect((await r.run('get_video', { video: 'not a ref' }, call())).error.code).toBe('invalid_arguments');
    expect(f.calls).toEqual([]);
  });

  test('nobody signed in: writes answer not_signed_in and send nothing to PeerTube', async () => {
    const f = fakeFetch({});
    const r = runner({ fetch: f.fetch });
    for (const [name, args] of [['create_channel', { name: 'abc', displayName: 'Abc' }], ['create_playlist', { name: 'P' }],
      ['list_playlists', {}], ['upload_video', { file: 'a.mp4' }], ['list_videos', { scope: 'mine' }]] as const) {
      const a: Answer = await r.run(name, args, call());
      expect(a.error?.code).toBe('not_signed_in');
      expect(a.error?.message).toContain('sign in');
    }
    expect(f.calls).toEqual([]);
  });

  test('public reads work without a sign-in; get_status says who is signed in', async () => {
    const f = fakeFetch({
      'GET /api/v1/videos': () => [200, { total: 1, data: [VIDEO] }],
      'GET /api/v1/config': () => [200, { instance: { name: 'PeerTube' }, serverVersion: '8.3.2' }],
      'GET /api/v1/users/me': () => [200, ME],
    });
    const anon = runner({ fetch: f.fetch });
    const list: Answer = await anon.run('list_videos', {}, call());
    expect(list.output).toMatchObject({ total: 1, videos: [{ id: 12, name: 'Clip', watchPath: `/w/${VIDEO.shortUUID}`, published: true, state: 'Published' }] });
    expect(f.calls[0].url).toBe('/api/v1/videos?sort=-publishedAt&count=10&start=0');
    expect((f.calls[0].init.headers as Record<string, string>).authorization).toBeUndefined();
    expect((await anon.run('get_status', {}, call())).output).toEqual({ state: 'ready', instance: 'PeerTube', version: '8.3.2', signedIn: false, user: null });
    const signed = runner({ fetch: f.fetch, storage: storage(SIGNED_IN) });
    expect((await signed.run('get_status', {}, call())).output.user).toEqual({ username: 'root', role: 'Administrator', channels: ['root_channel'] });
    expect((f.calls.at(-1)!.init.headers as Record<string, string>).authorization).toBe('Bearer at-1');
  });

  test('the setup page answers not_set_up (get_status: state "setup") without a request', async () => {
    const f = fakeFetch({});
    const r = runner({ mode: 'setup', fetch: f.fetch, storage: storage(SIGNED_IN) });
    expect((await r.run('list_videos', {}, call())).error.code).toBe('not_set_up');
    expect((await r.run('get_status', {}, call())).output).toEqual({ state: 'setup', signedIn: false, user: null });
    expect(f.calls).toEqual([]);
  });

  test('the starting page waits for PeerTube, then runs the action', async () => {
    let n = 0;
    const f = fakeFetch({
      'GET /api/v1/config': () => (++n < 4 ? [503, { error: 'starting' }] : [200, { instance: { name: 'PT' }, serverVersion: '8' }]),
    });
    const progress: unknown[] = [];
    const r = runner({ mode: 'starting', fetch: f.fetch });
    const a: Answer = await r.run('get_status', {}, call(progress));
    expect(a.output).toMatchObject({ state: 'ready', instance: 'PT' });
    expect(progress[0]).toEqual([0, 'PeerTube is starting']);
    expect(r.busy()).toBe(0);
  });

  test('the starting page: a backend that turns into the setup page answers not_set_up; one that never comes, starting', async () => {
    const setup = runner({ mode: 'starting', fetch: fakeFetch({ 'GET /api/v1/config': () => [409, { setup: true }] }).fetch });
    expect((await setup.run('list_videos', {}, call())).error.code).toBe('not_set_up');
    const never = runner({ mode: 'starting', fetch: fakeFetch({ 'GET /api/v1/config': () => [503, {}] }).fetch });
    const a: Answer = await never.run('list_videos', {}, call());
    expect(a.error?.code).toBe('starting');
  });

  test('an expired sign-in: PeerTube\'s page answers session_expired (it never renews behind the client\'s back)', async () => {
    const f = fakeFetch({ 'GET /api/v1/users/me': () => [401, { detail: 'expired' }] });
    const r = runner({ fetch: f.fetch, storage: storage(SIGNED_IN) });
    expect((await r.run('list_playlists', {}, call())).error.code).toBe('session_expired');
    expect(f.calls.map(c => c.url)).toEqual(['/api/v1/users/me']);
  });

  test('get_status with an expired sign-in: someone is signed in, and the answer says the sign-in must be renewed', async () => {
    const f = fakeFetch({
      'GET /api/v1/config': () => [200, { instance: { name: 'PeerTube' }, serverVersion: '8.3.2' }],
      'GET /api/v1/users/me': () => [401, { detail: 'expired' }],
    });
    const out = (await runner({ fetch: f.fetch, storage: storage(SIGNED_IN) }).run('get_status', {}, call())).output;
    expect(out).toMatchObject({ state: 'ready', signedIn: true, sessionExpired: true, user: null });
    expect(out.hint).toContain('expired');
  });

  test('every declared action is named as a string in the page code (acdev looks for the names in the built code)', () => {
    const code = readFileSync(join(ROOT, 'src/client-fixes/head/60-actions.js'), 'utf8');
    for (const a of config.actions) expect(code).toContain(`'${a.name}'`);
  });

  test('an expired sign-in on the starting page is renewed with the refresh token and kept for the client', async () => {
    const st = storage(SIGNED_IN);
    const f = fakeFetch({
      'GET /api/v1/config': () => [200, {}],
      'GET /api/v1/users/me': (_u, init) => ((init.headers as Record<string, string>).authorization === 'Bearer at-2' ? [200, ME] : [401, {}]),
      'GET /api/v1/oauth-clients/local': () => [200, { client_id: 'cid', client_secret: 'cs' }],
      'POST /api/v1/users/token': (_u, init) => {
        const b = new URLSearchParams(String(init.body));
        expect(b.get('grant_type')).toBe('refresh_token');
        expect(b.get('refresh_token')).toBe('rt-1');
        return [200, { access_token: 'at-2', refresh_token: 'rt-2', token_type: 'Bearer' }];
      },
      'GET /api/v1/accounts/root/video-playlists': () => [200, { total: 0, data: [] }],
    });
    const r = runner({ mode: 'starting', fetch: f.fetch, storage: st });
    expect((await r.run('list_playlists', {}, call())).output).toEqual({ total: 0, playlists: [] });
    expect(st.map.get('access_token')).toBe('at-2');
    expect(st.map.get('refresh_token')).toBe('rt-2');
  });

  test('PeerTube\'s refusals come back with its message', async () => {
    const f = fakeFetch({
      'GET /api/v1/users/me': () => [200, ME],
      'POST /api/v1/video-channels': () => [409, { detail: 'Cannot use this name: it is already used' }],
      'GET /api/v1/videos/12': () => [404, { detail: 'Video not found' }],
    });
    const r = runner({ fetch: f.fetch, storage: storage(SIGNED_IN) });
    expect((await r.run('create_channel', { name: 'root_channel', displayName: 'X' }, call())).error)
      .toEqual({ code: 'rejected', message: 'PeerTube refused: Cannot use this name: it is already used' });
    expect((await r.run('post_comment', { video: '12', text: 'hi' }, call())).error.code).toBe('not_found');
    expect((await r.run('create_playlist', { name: 'P', channel: 'nope' }, call())).error.message).toContain('root_channel');
  });

  test('upload_video reads the file in parts from the folder and sends them to the resumable upload', async () => {
    const size = 8 * 1024 * 1024 + 100;
    const reads: [string, string, number, number][] = [];
    const fs = {
      stat: async (root: string, path: string) => ({ name: path, kind: 'file', size, version: 'v1' }),
      readRange: async (root: string, path: string, offset: number, length: number, opts: { ifVersion?: string }) => {
        expect(opts.ifVersion).toBe('v1');
        reads.push([root, path, offset, length]);
        return { data: new Uint8Array(length), offset, size };
      },
    };
    const puts: string[] = [];
    const states = [2, 2, 1]; // after the upload, in the first wait, then published
    const f = fakeFetch({
      'GET /api/v1/users/me': () => [200, ME],
      'POST /api/v1/videos/upload-resumable': (_u, init) => {
        const h = init.headers as Record<string, string>;
        expect(h['x-upload-content-length']).toBe(String(size));
        expect(h['x-upload-content-type']).toBe('video/mp4');
        expect(JSON.parse(String(init.body))).toEqual({ name: 'summer trip', channelId: 7, privacy: 3, filename: 'summer_trip.mp4' });
        return [201, {}, { location: '//acde.local/api/v1/videos/upload-resumable?upload_id=abc' }];
      },
      'PUT /api/v1/videos/upload-resumable': (u, init) => {
        expect(u).toBe('/api/v1/videos/upload-resumable?upload_id=abc');
        const range = (init.headers as Record<string, string>)['content-range'];
        puts.push(range);
        return range.endsWith(`-${size - 1}/${size}`) ? [200, { video: { id: 12, uuid: VIDEO.uuid } }] : [308, null];
      },
      [`GET /api/v1/videos/${VIDEO.uuid}`]: () => {
        const s = states.length > 1 ? states.shift() : states[0];
        return [200, { ...VIDEO, state: s === 1 ? { id: 1, label: 'Published' } : { id: 2, label: 'To transcode' } }];
      },
      'GET /api/v1/jobs/active': () => [200, { data: [{ data: { videoUUID: VIDEO.uuid }, progress: 50 }] }],
    });
    const progress: [number, string][] = [];
    const r = runner({ fetch: f.fetch, storage: storage(SIGNED_IN), fs: async () => fs });
    const a: Answer = await r.run('upload_video', { file: 'holiday/summer_trip.mp4' }, call(progress));
    expect(a.error).toBeUndefined();
    expect(a.output).toMatchObject({ id: 12, state: 'Published', published: true });
    expect(reads).toEqual([['videos', 'holiday/summer_trip.mp4', 0, 8388608], ['videos', 'holiday/summer_trip.mp4', 8388608, 100]]);
    expect(puts).toEqual([`bytes 0-8388607/${size}`, `bytes 8388608-${size - 1}/${size}`]);
    // acde:actions takes the part done as a fraction: 0.8 is shown as 80 %.
    expect(progress.map(p => p[0])).toEqual([0, 0.8, 0.8, 0.9]);
    expect(progress.at(-1)![1]).toBe('PeerTube: To transcode 50%');
  });

  test('upload_video: a missing file and a refused upload give clean errors; a failed upload gives its session up', async () => {
    const enoent = Object.assign(new Error('nope'), { code: 'ENOENT' });
    const fsMissing = { stat: async () => { throw enoent; } };
    const f = fakeFetch({ 'GET /api/v1/users/me': () => [200, ME] });
    const r = runner({ fetch: f.fetch, storage: storage(SIGNED_IN), fs: async () => fsMissing });
    const a: Answer = await r.run('upload_video', { file: 'gone.mp4', folder: 'downloads' }, call());
    expect(a.error).toEqual({ code: 'file_not_found', message: 'No file "gone.mp4" in the downloads folder.' });

    const fs = { stat: async () => ({ kind: 'file', size: 10, version: 'v' }), readRange: async () => ({ data: new Uint8Array(10) }) };
    const g = fakeFetch({
      'GET /api/v1/users/me': () => [200, ME],
      'POST /api/v1/videos/upload-resumable': () => [201, {}, { location: '/api/v1/videos/upload-resumable?upload_id=z' }],
      'PUT /api/v1/videos/upload-resumable': () => [422, { detail: 'Video file unreadable.' }],
      'DELETE /api/v1/videos/upload-resumable': () => [204, null],
    });
    const r2 = runner({ fetch: g.fetch, storage: storage(SIGNED_IN), fs: async () => fs });
    const b: Answer = await r2.run('upload_video', { file: 'bad.mp4' }, call());
    expect(b.error).toEqual({ code: 'rejected', message: 'PeerTube refused: Video file unreadable.' });
    await Bun.sleep(1);
    expect(g.calls.map(c => c.method)).toEqual(['GET', 'POST', 'PUT', 'DELETE']);
  });

  test('add_to_playlist resolves the video and the playlist first', async () => {
    const f = fakeFetch({
      'GET /api/v1/video-playlists/kA3bC9dEfGhJkLmNpQrStU': () => [200, { id: 3, uuid: 'p-uuid', shortUUID: 'kA3bC9dEfGhJkLmNpQrStU', displayName: 'P', videosLength: 0, privacy: { label: 'Private' } }],
      [`GET /api/v1/videos/${VIDEO.shortUUID}`]: () => [200, VIDEO],
      'POST /api/v1/video-playlists/p-uuid/videos': (_u, init) => {
        expect(JSON.parse(String(init.body))).toEqual({ videoId: 12 });
        return [200, { videoPlaylistElement: { id: 99 } }];
      },
    });
    const r = runner({ fetch: f.fetch, storage: storage(SIGNED_IN) });
    const a: Answer = await r.run('add_to_playlist', { playlist: '/w/p/kA3bC9dEfGhJkLmNpQrStU', video: `/w/${VIDEO.shortUUID}` }, call());
    expect(a.output).toMatchObject({ playlist: { displayName: 'P', videos: 1 }, video: { name: 'Clip' }, elementId: 99 });
  });

  test('an unknown action answers no_action', async () => {
    expect((await runner({}).run('delete_everything', {}, call())).error.code).toBe('no_action');
  });
});

describe('pages', () => {
  test('PeerTube\'s pages, the starting page and the setup page all carry the handlers', () => {
    const block = headBlock(join(ROOT, 'src/client-fixes/head'));
    expect(block.startsWith(BEGIN)).toBe(true);
    expect(block).toContain("m.actions.handle(action");
    expect(STARTING_HTML).toContain('window.__dopameActionsMode = "starting"');
    expect(STARTING_HTML).toContain("m.actions.handle(action");
    // The starting page waits for a running action before it loads PeerTube's page.
    expect(STARTING_HTML).toContain('a.busy() > 0');
    expect(renderSetup()).toContain('window.__dopameActionsMode = "setup"');
    expect(renderSetup()).not.toContain('{{ACTIONS}}');
    expect(() => actionsScript('setup')).not.toThrow();
  });
});
