// The five core features of PeerTube (README 「核心功能怎么验」) end to end in the real page runtime, plus the Review
// Focus checks of the plan (a corrupt upload, a French browser). All tests of this file share one folder and so one
// data directory (fileHome): the first test sets root's password on a fresh one, the next ones build on it, and each
// test starts and quits the whole app (backend, PostgreSQL, Valkey) once. See e2e/helpers.ts.
//
// Run alone (`acdev test -t "plays and seeks"`) a test still works: it sets the password and uploads its video itself
// when the earlier tests did not run.
import { afterAll, expect, test } from 'acdev/test';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  alive, backendPids, dismissWelcome, ensureAdmin, expectNoErrorToast, expectPlaying, fileButton, fileHome, goto,
  isLoggedIn, logIn, logOut, makeVideo, menuLink, PASSWORD, peertubeShown, playerState, RUN, seekToMiddle,
  setAdminPasswordIfAsked, unhandled, uploadVideo, waitForState, withApp, type AppSession,
} from './helpers';

const TIMEOUT = 300_000;
const HOME = fileHome('core');

afterAll(() => {
  if (!process.env.PEERTUBE_E2E_HOME) rmSync(HOME, { recursive: true, force: true });
});

// What the tests of this run made, for the ones after them.
const made: { title?: string; watch?: string; playlist?: string; comment?: string } = {};

// The video of this run (30 s, so there is time to seek and see it play on): uploaded by "uploads a video and waits
// for transcoding", or here when that test did not run.
async function theVideo(session: AppSession): Promise<{ title: string; watch: string }> {
  if (!made.title || !made.watch) {
    const title = `E2E video ${RUN}`;
    made.watch = await uploadVideo(session, makeVideo(join(HOME, 'e2e-30s.mp4'), 30), title);
    made.title = title;
    await waitForState(session.app, title);
  }
  return { title: made.title, watch: made.watch };
}

test('sets the admin password and logs in', async () => {
  await withApp(HOME, async session => {
    const { app } = session;
    // A fresh data directory shows the setup page; on the second pass of scripts/quality-check.sh (same data) root
    // exists already and PeerTube comes up directly.
    const asked = await setAdminPasswordIfAsked(app);
    console.log(`setup page shown: ${asked}`);
    await expect(peertubeShown(app)).toBeVisible();
    // The page fixes of src/client-fixes/head are inlined (00-dopame.js marks <html>).
    expect(await app.evaluate<string | undefined>('document.documentElement.dataset.dopame')).toBe('1');
    // Logged in from an earlier run of this folder: log out first, so the login below is a real one.
    if (await isLoggedIn(app)) await logOut(app);

    // A wrong password is refused with PeerTube's message, the right one logs in.
    await app.getByRole('link', { name: 'Login', exact: true }).click();
    await app.getByRole('textbox', { name: 'Username or email address' }).fill('root');
    await app.getByRole('textbox', { name: 'Password', exact: true }).fill(`${PASSWORD}-wrong`);
    await app.getByRole('button', { name: 'Login', exact: true }).click();
    await expect(app.getByText(/Incorrect username or password/i)).toBeVisible({ timeout: 15_000 });
    await goto(app, '/videos/browse');
    await logIn(app);
    await dismissWelcome(app);
    await expect(app.getByRole('link', { name: 'Overview', exact: true })).toBeVisible(); // Administration menu

    // Patch 0004: the account's host is "acde.local" (no ":80"), so its handle is root@acde.local.
    const account = await app.evaluate<{ host: string; url: string }>(
      "fetch('/api/v1/accounts/root').then(r => r.json()).then(a => ({ host: a.host, url: a.url }))");
    console.log(`account host: ${account.host}, url: ${account.url}`);
    expect(account.host).toBe('acde.local');
    expect(account.url).not.toContain(':80');
    expect(await app.evaluate<boolean>("document.body.innerText.includes('root@acde.local:80')")).toBe(false);
    expect(unhandled(session)).toEqual([]);
    await expectNoErrorToast(app);
  });
}, TIMEOUT);

test('uploads a video and waits for transcoding', async () => {
  await withApp(HOME, async session => {
    const { app } = session;
    await ensureAdmin(app);
    const title = `E2E video ${RUN}`;
    const file = makeVideo(join(HOME, 'e2e-30s.mp4'), 30);
    const t0 = Date.now();
    made.watch = await uploadVideo(session, file, title);
    made.title = title;
    const state = await waitForState(app, title);
    console.log(`"${title}" uploaded and ${state} after ${Date.now() - t0} ms`);
    expect(unhandled(session)).toEqual([]);
    await expectNoErrorToast(app);
  });
}, TIMEOUT);

test('plays and seeks', async () => {
  await withApp(HOME, async session => {
    const { app } = session;
    await ensureAdmin(app);
    const { title, watch } = await theVideo(session);
    await goto(app, watch);
    await expect(app.getByRole('heading', { name: title, level: 1 })).toBeVisible({ timeout: 30_000 });
    const playing = await expectPlaying(app, 30_000, session);
    expect(playing.duration).toBeGreaterThan(29);
    expect(playing.error).toBeNull();

    const seek = await seekToMiddle(session);
    // The click in the middle of the bar seeks there ('seeked' near the middle), then the video plays on from there.
    expect(Math.abs(seek.seeked[0] - playing.duration / 2)).toBeLessThan(playing.duration * 0.1);
    const seeked = seek.seeked[0];
    await expect.poll(async () => (await playerState(app)).currentTime, { timeout: 10_000 }).toBeGreaterThan(seeked + 1);
    const after = await playerState(app);
    console.log(`played to ${playing.currentTime.toFixed(2)} s, seeked to ${seeked.toFixed(2)} s (${seek.ms[0]} ms after the press), then ${after.currentTime.toFixed(2)} s`);
    expect(after.readyState).toBeGreaterThanOrEqual(3);
    expect(after.paused).toBe(false);

    // The embed player's page (what Share → Embed puts in an <iframe>, standalone/videos/embed.html) carries the head
    // fixes too, and plays: without them its video.js player stays black. Opened as the window's page: the runtime
    // does not load an <iframe> from the app's backend (README 「已知问题」).
    await goto(app, `/videos/embed/${watch.split('/').pop()}`);
    expect(await app.evaluate<string | undefined>('document.documentElement.dataset.dopame')).toBe('1');
    await app.locator('.vjs-big-play-button').first().click();
    await expect.poll(async () => (await playerState(app))?.currentTime ?? 0, { timeout: 30_000 }).toBeGreaterThan(1);
    const embed = await playerState(app);
    console.log(`embed page: playing at ${embed.currentTime.toFixed(2)} s`);
    expect(embed.error).toBeNull();
    expect(unhandled(session)).toEqual([]);
    await expectNoErrorToast(app);
  });
}, TIMEOUT);

test('creates a channel and a playlist with the video', async () => {
  await withApp(HOME, async session => {
    const { app } = session;
    await ensureAdmin(app);
    const { title, watch } = await theVideo(session);

    const handle = `e2e_${RUN}`;
    const channel = `E2E Channel ${RUN}`;
    await menuLink(app, 'Channels');
    await app.getByRole('link', { name: 'Create video channel' }).click();
    await app.getByRole('textbox', { name: 'Name', exact: true }).fill(handle);
    await app.getByRole('textbox', { name: 'Display name' }).fill(channel);
    await app.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(app.getByText(`Video channel ${channel} created.`)).toBeVisible({ timeout: 15_000 });
    await menuLink(app, 'Channels');
    await expect(app.getByRole('link', { name: channel, exact: true })).toBeVisible();

    const playlist = `E2E Playlist ${RUN}`;
    await menuLink(app, 'Playlists');
    await app.getByRole('link', { name: 'Create playlist' }).click();
    await app.getByRole('textbox', { name: 'Display name' }).fill(playlist);
    await app.getByRole('button', { name: 'Create', exact: true }).click();
    await expect(app.getByText(`Playlist ${playlist} created.`)).toBeVisible({ timeout: 15_000 });

    // The video into the playlist: its watch page, SAVE, tick the playlist.
    await goto(app, watch);
    await expect(app.getByRole('heading', { name: title, level: 1 })).toBeVisible({ timeout: 30_000 });
    await app.getByRole('button', { name: 'SAVE', exact: true }).last().click();
    await app.getByRole('button', { name: playlist, exact: true }).click();
    await expect(app.getByText(`Video added in ${playlist}`)).toBeVisible({ timeout: 15_000 });
    made.playlist = playlist;

    // The playlist's page lists the video.
    await menuLink(app, 'Playlists');
    await app.getByRole('link', { name: playlist, exact: true }).first().click();
    await expect(app.getByRole('link', { name: title, exact: true }).first()).toBeVisible({ timeout: 15_000 });
    expect(unhandled(session)).toEqual([]);
    await expectNoErrorToast(app);
  });
}, TIMEOUT);

test('posts a comment that survives restart', async () => {
  const comment = `Hello from the Dopame e2e ${RUN}`;
  let watch = '';
  await withApp(HOME, async session => {
    const { app } = session;
    await ensureAdmin(app);
    const video = await theVideo(session);
    watch = video.watch;
    await goto(app, watch);
    await expect(app.getByRole('heading', { name: video.title, level: 1 })).toBeVisible({ timeout: 30_000 });
    const box = app.getByRole('textbox', { name: 'Add comment...' });
    await box.fill(comment);
    await app.getByRole('button', { name: 'Comment', exact: true }).click();
    await expect(app.getByText(comment, { exact: true })).toBeVisible({ timeout: 15_000 });
    made.comment = comment;
    expect(unhandled(session)).toEqual([]);
    await expectNoErrorToast(app);
  });

  // Restart: the app quit (every window, the backend, PostgreSQL, Valkey), then started again on the same data.
  await withApp(HOME, async session => {
    const { app } = session;
    expect(await isLoggedIn(app)).toBe(true);
    await goto(app, watch);
    await expect(app.getByText(comment, { exact: true })).toBeVisible({ timeout: 30_000 });
    expect(unhandled(session)).toEqual([]);
    await expectNoErrorToast(app);
  });
}, TIMEOUT);

test('a corrupt upload fails without crashing', async () => {
  await withApp(HOME, async session => {
    const { app } = session;
    await ensureAdmin(app);
    const [pid] = backendPids(session);
    expect(pid).toBeGreaterThan(0);

    // Not a video at all (text named .mp4): refused at upload, with PeerTube's message on the page.
    const garbage = join(HOME, 'corrupt.mp4');
    // Fixed bytes, not random ones: random data is now and then probed by ffprobe as some audio format (seen once in
    // the 2026-12-10 quality run: the upload was accepted and its transcoding job failed instead).
    writeFileSync(garbage, Buffer.alloc(64 * 1024, 'this is not a video file\n'));
    await menuLink(app, 'Publish');
    const select = fileButton(app);
    await expect(select).toBeVisible({ timeout: 30_000 });
    await session.acde.chooseFiles([garbage]);
    await select.click();
    await expect(app.getByText('Video file unreadable.')).toBeVisible({ timeout: 60_000 });
    await expect(app.getByRole('button', { name: 'Retry' })).toBeVisible();

    // Leaving the failed upload: PeerTube asks in its own dialog ("Leave page"), and the menu works again.
    await menuLink(app, 'Home');
    const leave = app.getByRole('button', { name: 'Leave page' });
    await expect(leave.or(app.getByRole('heading', { name: 'Browse videos', level: 1 }))).toBeVisible({ timeout: 15_000 });
    if (await leave.isVisible()) await leave.click();
    await expect(app.getByRole('heading', { name: 'Browse videos', level: 1 })).toBeVisible({ timeout: 15_000 });

    // A video cut off after its first seconds (header complete, the rest missing): accepted, transcoded from what
    // is there, and published, not stuck in "transcoding".
    const full = makeVideo(join(HOME, 'e2e-30s.mp4'), 30);
    const cut = join(HOME, 'truncated.mp4');
    const fast = join(HOME, 'faststart.mp4');
    const r = Bun.spawnSync([join(import.meta.dir, '..', 'vendor', 'ffmpeg', 'bin', 'ffmpeg'), '-v', 'error', '-y',
      '-i', full, '-c', 'copy', '-movflags', '+faststart', fast]);
    expect(r.exitCode).toBe(0);
    const bytes = await Bun.file(fast).bytes();
    writeFileSync(cut, bytes.subarray(0, Math.floor(bytes.length / 3)));
    const title = `E2E truncated ${RUN}`;
    await uploadVideo(session, cut, title);
    // PeerTube transcodes what is there; it has been Published in every run (a failed job would show "Transcoding
    // failed", which is not what a user should get here).
    const state = await waitForState(app, title, /^(Published|Transcoding failed)$/);
    expect(state).toBe('Published');
    console.log(`truncated upload: ${state}`);

    // The backend kept running: same process, PeerTube answers, nothing unhandled.
    expect(alive(pid)).toBe(true);
    expect(backendPids(session)).toEqual([pid]);
    expect(await app.evaluate<number>("fetch('/api/v1/config').then(r => r.status)")).toBe(200);
    expect(unhandled(session)).toEqual([]);
    // After leaving the failed upload's page (its "Video file unreadable." is inline, not a toast).
    await expectNoErrorToast(app);
  });
}, TIMEOUT);

test('french browser gets the en-US page', async () => {
  // The runtime's language comes from the session's locale: French here. Only en-US and zh-Hans-CN are shipped
  // (patch 0002 falls back to en-US instead of answering 500).
  await withApp(HOME, async session => {
    const { app } = session;
    await setAdminPasswordIfAsked(app);
    await expect(peertubeShown(app)).toBeVisible({ timeout: 60_000 });
    const language = await app.evaluate<string>('navigator.language');
    console.log(`navigator.language: ${language}`);
    // English page: PeerTube's own English labels, the en-US client.
    await goto(app, '/videos/browse');
    await expect(app.getByRole('heading', { name: 'Browse videos', level: 1 })).toBeVisible({ timeout: 30_000 });
    expect(await app.evaluate<string>("[...document.scripts].map(s => s.src).find(s => s.includes('/client/')) ?? ''"))
      .toContain('/client/en-US/');
    // Whatever the runtime sends, a French or German Accept-Language and a French path all get the en-US page.
    const answers = await app.evaluate<string[]>(`Promise.all([
      fetch('/videos/browse', { headers: { 'accept-language': 'fr-FR,fr;q=0.9' } }),
      fetch('/videos/browse', { headers: { 'accept-language': 'de' } }),
      fetch('/fr-FR/videos/browse'),
    ].map(p => p.then(async r => r.status + ' ' + ((await r.text()).includes('/client/en-US/') ? 'en-US' : 'other'))))`);
    expect(answers).toEqual(['200 en-US', '200 en-US', '200 en-US']);
    expect(unhandled(session)).toEqual([]);
    await expectNoErrorToast(app);
  }, { LANG: 'fr_FR.UTF-8', LANGUAGE: 'fr_FR:fr', LC_ALL: 'fr_FR.UTF-8' });
}, TIMEOUT);
