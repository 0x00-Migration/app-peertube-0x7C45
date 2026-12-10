// The app's actions (acde.config.jsonc "actions", src/client-fixes/head/60-actions.js) called as an agent calls them,
// with acde.action(), in the real page runtime: on the setup page, with nobody signed in, every action signed in (and
// what it did, seen in the window as a person sees it), and a call while no window is open (the app starts, the
// starting page waits for PeerTube and runs it). All tests of this file share one data directory (fileHome).
import { afterAll, expect, test } from 'acdev/test';
import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  APP, backendPids, ensureAdmin, expectNoErrorToast, fileHome, goto, isLoggedIn, logOut, makeVideo, menuLink,
  pageErrors, pastStartingPage, peertubeShown, RUN, setAdminPasswordIfAsked, unhandled, videoRow, withApp,
  type AppSession,
} from './helpers';

const TIMEOUT = 300_000;
const HOME = fileHome('actions');

afterAll(() => {
  if (!process.env.PEERTUBE_E2E_HOME) rmSync(HOME, { recursive: true, force: true });
});

type Answer = { ok?: true; output?: any; error?: { code: string; message: string }; approved?: boolean };

async function act(session: AppSession, name: string, args: object = {}, updates?: unknown[]): Promise<Answer> {
  const t0 = Date.now();
  const answer = await session.acde.action(APP, name, args, updates ? { update: u => updates.push(u) } : undefined) as Answer;
  console.log(`action ${name} ${JSON.stringify(args)} -> ${answer.ok ? 'ok' : `error ${answer.error?.code}`} (${Date.now() - t0} ms)`);
  return answer;
}

// The shared place "videos" of the session (acdev keeps the places under $XDG_DATA_HOME/acdev/places/<name>).
function videosPlace(session: AppSession): string {
  const dir = join(session.home, 'xdg-data', 'acdev', 'places', 'videos');
  mkdirSync(dir, { recursive: true });
  return dir;
}

test('actions answer cleanly on the setup page and with nobody signed in', async () => {
  await withApp(HOME, async session => {
    const { app } = session;
    const setup = await app.getByRole('heading', { name: '欢迎使用 PeerTube', level: 1 }).isVisible().catch(() => false);
    if (setup) {
      // A fresh data directory: the first-start page. No user exists, so nothing can be done yet; it says so at once.
      expect((await act(session, 'get_status')).output).toEqual({ state: 'setup', signedIn: false, user: null });
      const list = await act(session, 'list_videos');
      expect(list.error?.code).toBe('not_set_up');
      expect(list.error?.message).toContain('administrator password');
    }
    await setAdminPasswordIfAsked(app);
    if (await isLoggedIn(app)) await logOut(app);

    const status = await act(session, 'get_status');
    expect(status.output).toMatchObject({ state: 'ready', signedIn: false, user: null });
    // Public reads work, anything of a user's is refused with a reason (and nothing is created).
    expect((await act(session, 'search_videos', { query: 'nothing-like-this-exists' })).output).toEqual({ total: 0, videos: [] });
    for (const [name, args] of [['create_channel', { name: `nobody_${RUN}`, displayName: 'Nobody' }],
      ['create_playlist', { name: 'Nobody' }], ['upload_video', { file: 'x.mp4' }], ['list_videos', { scope: 'mine' }]] as const) {
      const a = await act(session, name, args);
      expect(a.error?.code).toBe('not_signed_in');
    }
    // Arguments are checked first.
    expect((await act(session, 'list_videos', { count: 500 })).error).toEqual({ code: 'invalid_arguments', message: 'count: at most 50' });
    expect((await act(session, 'upload_video', { file: '/etc/passwd.mp4' })).error?.code).toBe('invalid_arguments');
    // A name that is not declared.
    expect((await act(session, 'delete_video', {})).error?.code).toBe('no_action');
    await expect(peertubeShown(app)).toBeVisible();
    expect(unhandled(session)).toEqual([]);
    expect(pageErrors(session)).toEqual([]);
  });
}, TIMEOUT);

test('every action, signed in, and what it did in the window', async () => {
  await withApp(HOME, async session => {
    const { app } = session;
    await ensureAdmin(app);
    const status = await act(session, 'get_status');
    expect(status.output).toMatchObject({ state: 'ready', signedIn: true, user: { username: 'root', role: 'Administrator' } });

    // upload_video: a file of the person's Videos folder, read through acde:fs, waits for the transcoding.
    const file = `clip-${RUN}.mp4`;
    copyFileSync(makeVideo(join(HOME, 'e2e-10s.mp4'), 10), join(videosPlace(session), file));
    const title = `Agent video ${RUN}`;
    const updates: { kind: string; done?: number; text?: string }[] = [];
    const t0 = Date.now();
    const up = await act(session, 'upload_video', { file, name: title, privacy: 'public' }, updates);
    expect(up.error).toBeUndefined();
    expect(up.output).toMatchObject({ name: title, state: 'Published', published: true, privacy: 'Public' });
    console.log(`upload_video: ${Date.now() - t0} ms, updates ${JSON.stringify(updates.map(u => u.kind === 'progress' ? `${u.done} ${u.text}` : u.kind))}`);
    expect(updates.some(u => u.kind === 'progress')).toBe(true);
    // The part done is a fraction (acdev shows 0.8 as 80 %), rising, and below 1 until the transcoding is done.
    const done = updates.filter(u => u.kind === 'progress').map(u => u.done!);
    expect(done.every((d, i) => d >= 0 && d <= 1 && (i === 0 || d >= done[i - 1]))).toBe(true);
    expect(done).toContain(0.8);
    const video = up.output as { id: number; shortUUID: string; watchPath: string };
    // A file outside the folder or missing: refused.
    expect((await act(session, 'upload_video', { file: `missing-${RUN}.mp4` })).error?.code).toBe('file_not_found');

    const mine = await act(session, 'list_videos', { scope: 'mine', count: 50 });
    expect(mine.output.videos.map((v: { name: string }) => v.name)).toContain(title);
    const recent = await act(session, 'list_videos', {});
    expect(recent.output.videos[0]).toMatchObject({ name: title, watchPath: video.watchPath });
    const found = await act(session, 'search_videos', { query: `Agent video ${RUN}` });
    expect(found.output.videos.map((v: { name: string }) => v.name)).toContain(title);
    const details = await act(session, 'get_video', { video: `http://acde.local${video.watchPath}` });
    expect(details.output).toMatchObject({ id: video.id, name: title, published: true, state: 'Published', duration: 10 });

    // Channels.
    const handle = `agent_${RUN}`;
    const channel = await act(session, 'create_channel', { name: handle, displayName: `Agent Channel ${RUN}` });
    expect(channel.output).toMatchObject({ name: handle, displayName: `Agent Channel ${RUN}`, path: `/c/${handle}` });
    expect((await act(session, 'create_channel', { name: handle, displayName: 'again' })).error?.code).toBe('rejected');
    const channels = await act(session, 'list_channels', {});
    expect(channels.output.channels.map((c: { name: string }) => c.name)).toContain(handle);
    expect((await act(session, 'list_channels', { scope: 'all' })).output.total).toBeGreaterThanOrEqual(2);

    // Playlists.
    const playlistName = `Agent Playlist ${RUN}`;
    const playlist = await act(session, 'create_playlist', { name: playlistName, privacy: 'public', channel: handle });
    expect(playlist.output).toMatchObject({ displayName: playlistName, privacy: 'Public', videos: 0, channel: handle });
    const added = await act(session, 'add_to_playlist', { playlist: playlist.output.watchPath, video: video.shortUUID });
    expect(added.output).toMatchObject({ playlist: { displayName: playlistName }, video: { name: title } });
    const playlists = await act(session, 'list_playlists', {});
    expect(playlists.output.playlists.find((p: { displayName: string }) => p.displayName === playlistName)).toMatchObject({ videos: 1 });

    // Comments.
    const text = `Posted by the assistant ${RUN}`;
    const posted = await act(session, 'post_comment', { video: String(video.id), text });
    expect(posted.output).toMatchObject({ text, video: { name: title } });
    const comments = await act(session, 'list_comments', { video: video.shortUUID });
    expect(comments.output.comments[0]).toMatchObject({ text, account: 'root@acde.local' });

    // The window shows all of it, as a person finds it.
    await menuLink(app, 'Videos');
    await expect(videoRow(app, title)).toHaveCount(1, { timeout: 30_000 });
    await goto(app, video.watchPath);
    await expect(app.getByRole('heading', { name: title, level: 1 })).toBeVisible({ timeout: 30_000 });
    await expect(app.getByText(text, { exact: true })).toBeVisible({ timeout: 30_000 });
    await menuLink(app, 'Channels');
    await expect(app.getByRole('link', { name: `Agent Channel ${RUN}`, exact: true })).toBeVisible({ timeout: 15_000 });
    await menuLink(app, 'Playlists');
    await app.getByRole('link', { name: playlistName, exact: true }).first().click();
    await expect(app.getByRole('link', { name: title, exact: true }).first()).toBeVisible({ timeout: 15_000 });
    expect(unhandled(session)).toEqual([]);
    expect(pageErrors(session)).toEqual([]);
    await expectNoErrorToast(app);
  });
}, TIMEOUT);

test('an action called with no window open starts the app and runs once PeerTube is up', async () => {
  await withApp(HOME, async session => {
    await ensureAdmin(session.app);
    // The last window closed: the backend (PeerTube, PostgreSQL, Valkey) stops.
    await session.app.close();
    await expect.poll(async () => (await session.acde.windows()).filter(w => w.app === APP).length, { timeout: 15_000 }).toBe(0);
    const before = backendPids(session).length;

    // The call starts the app; its window opens on the "starting" page, whose handler waits for PeerTube.
    const updates: { kind: string; text?: string }[] = [];
    const t0 = Date.now();
    const answer = await act(session, 'list_videos', { scope: 'mine' }, updates);
    console.log(`list_videos with no window: ${Date.now() - t0} ms, updates ${JSON.stringify(updates)}`);
    expect(answer.error).toBeUndefined();
    expect(answer.output.total).toBeGreaterThanOrEqual(1);
    expect(backendPids(session).length).toBe(before + 1);

    // The call opened the app's window (on the starting page); it then turns into PeerTube's page, still signed in.
    await expect.poll(async () => (await session.acde.windows()).filter(w => w.app === APP).length, { timeout: 15_000 }).toBe(1);
    const app = session.acde.window({ app: APP });
    await pastStartingPage(app);
    expect(await isLoggedIn(app)).toBe(true);
    expect(unhandled(session)).toEqual([]);
    expect(pageErrors(session)).toEqual([]);
    await expectNoErrorToast(app);
  });
}, TIMEOUT);
