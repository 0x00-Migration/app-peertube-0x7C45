// The 「优秀」 checks that need a live session of their own: data kept across a full quit (video, channel, playlist,
// comment), a clean shutdown when the last window closes (no PostgreSQL / Valkey / ffmpeg of the data directory left),
// reopening after that, and a large upload (≥ 200 MB) that completes and plays. Run by scripts/quality-check.sh
// (PEERTUBE_QUALITY=1); skipped otherwise (they take minutes and ~1 GB of temporary space). Screenshots go to
// $PEERTUBE_QUALITY_OUT when it is set.
import { expect, test } from 'acdev/test';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  APP, backendLines, backendPids, ensureAdmin, expectNoErrorToast, expectPlaying, FFMPEG, goto, isLoggedIn, keepEvidence,
  launchApp, menuLink, pageErrors, pastStartingPage, playerState, processesOf, RUN, makeVideo, seekToMiddle, unhandled,
  uploadVideo, videoRow, waitForState,
  type AppSession,
} from '../e2e/helpers';

const ENABLED = process.env.PEERTUBE_QUALITY === '1';
const OUT = process.env.PEERTUBE_QUALITY_OUT;
const TIMEOUT = 600_000;

// One line per finding, collected by the script from the test output.
function note(text: string): void {
  for (const line of text.split('\n')) console.log(`quality: ${line}`);
}

async function shot(session: AppSession, name: string): Promise<void> {
  if (!OUT) return;
  mkdirSync(OUT, { recursive: true });
  await session.app.screenshot({ path: join(OUT, `${name}.png`) });
  note(`screenshot ${name}.png`);
}

async function withApp(home: string, body: (s: AppSession) => Promise<void>) {
  const session = await launchApp(home);
  try {
    await body(session);
  } catch (error) {
    await keepEvidence(session);
    throw error;
  } finally {
    await session.close();
  }
}

// The acde runtime process of a session (the one that runs the pages), found by its HOME.
function runtimePid(home: string): number | undefined {
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const cmd = readFileSync(`/proc/${name}/cmdline`, 'utf8');
      if (!cmd.includes('libexec/acdev\0desktop')) continue;
      if (readFileSync(`/proc/${name}/environ`, 'utf8').split('\0').includes(`HOME=${home}`)) return Number(name);
    } catch {
      // gone meanwhile
    }
  }
  return undefined;
}

function rssMb(pid: number | undefined): number {
  if (!pid) return NaN;
  const m = readFileSync(`/proc/${pid}/status`, 'utf8').match(/VmRSS:\s+(\d+) kB/);
  return m ? Math.round(Number(m[1]) / 1024) : NaN;
}

test.if(ENABLED)('data is kept across a full quit; closing the last window shuts the backend down cleanly', async ({ home }) => {
  const title = `Kept video ${RUN}`;
  const channel = `Kept Channel ${RUN}`;
  const playlist = `Kept Playlist ${RUN}`;
  const comment = `Kept comment ${RUN}`;
  let watch = '';

  // 1. Create data: a video, a channel, a playlist with the video, a comment.
  await withApp(home, async session => {
    const { app } = session;
    await ensureAdmin(app);
    watch = await uploadVideo(session, makeVideo(join(home, 'kept-10s.mp4'), 10), title);
    await waitForState(app, title);
    await menuLink(app, 'Channels');
    await app.getByRole('link', { name: 'Create video channel' }).click();
    await app.getByRole('textbox', { name: 'Name', exact: true }).fill(`kept_${RUN}`);
    await app.getByRole('textbox', { name: 'Display name' }).fill(channel);
    await app.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(app.getByText(`Video channel ${channel} created.`)).toBeVisible({ timeout: 15_000 });
    await menuLink(app, 'Playlists');
    await app.getByRole('link', { name: 'Create playlist' }).click();
    await app.getByRole('textbox', { name: 'Display name' }).fill(playlist);
    await app.getByRole('button', { name: 'Create', exact: true }).click();
    await expect(app.getByText(`Playlist ${playlist} created.`)).toBeVisible({ timeout: 15_000 });
    await goto(app, watch);
    await expect(app.getByRole('heading', { name: title, level: 1 })).toBeVisible({ timeout: 30_000 });
    await app.getByRole('button', { name: 'SAVE', exact: true }).last().click();
    await app.getByRole('button', { name: playlist, exact: true }).click();
    await expect(app.getByText(`Video added in ${playlist}`)).toBeVisible({ timeout: 15_000 });
    await app.getByRole('textbox', { name: 'Add comment...' }).fill(comment);
    await app.getByRole('button', { name: 'Comment', exact: true }).click();
    await expect(app.getByText(comment, { exact: true })).toBeVisible({ timeout: 15_000 });
    note(`created video "${title}", channel "${channel}", playlist "${playlist}" with the video, comment "${comment}"`);
    expect(unhandled(session)).toEqual([]);
    await expectNoErrorToast(app);
  });
  // withApp closed the session: acdev runtime quit, so every window and the backend are gone (as `acdev stop`).
  // The runtime has quit; the backend finishes its own bounded shutdown (≤ 2.7 s, src/server.ts) and stops PostgreSQL
  // and Valkey. Nothing of the data directory may be left after that.
  const quitAt = Date.now();
  const atQuit = processesOf(join(home, 'xdg-data'));
  await expect.poll(() => processesOf(join(home, 'xdg-data')), { timeout: 5000, intervals: [100] }).toEqual([]);
  note(`after the full quit: ${atQuit.length} process(es) of the data directory still shutting down when the runtime` +
    ` exited, none left ${Date.now() - quitAt} ms later`);

  // 2. Reopen: still logged in, all four still there. Then close the app's last window, and open it again.
  await withApp(home, async session => {
    const { app } = session;
    expect(await isLoggedIn(app)).toBe(true);
    await menuLink(app, 'Videos');
    await expect(videoRow(app, title)).toHaveCount(1, { timeout: 30_000 });
    await menuLink(app, 'Channels');
    await expect(app.getByRole('link', { name: channel, exact: true })).toBeVisible({ timeout: 15_000 });
    await menuLink(app, 'Playlists');
    await app.getByRole('link', { name: playlist, exact: true }).first().click();
    await expect(app.getByRole('link', { name: title, exact: true }).first()).toBeVisible({ timeout: 15_000 });
    await goto(app, watch);
    await expect(app.getByText(comment, { exact: true })).toBeVisible({ timeout: 30_000 });
    await expectPlaying(app, 30_000, session);
    note('after a full quit and reopen: logged in; the video (plays), the channel, the playlist with the video and the comment are there');
    await shot(session, 'data-after-reopen');
    await expectNoErrorToast(app);

    const dataDir = session.dataDir;
    expect(processesOf(dataDir).length).toBeGreaterThanOrEqual(2); // PostgreSQL and Valkey run
    const closed = await session.app.close();
    note(`closed the last window: ${closed.text.split('\n')[0]}`);
    await expect.poll(() => backendLines(session).some(l => l.includes(`[${APP}] shut down cleanly`)), { timeout: 15_000 })
      .toBe(true);
    const shutdown = backendLines(session).filter(l => /SIGTERM: shutting down|shut down cleanly|\] stopped|exited/.test(l));
    note(`backend after the last window closed:\n${shutdown.map(l => `    ${l.trim()}`).join('\n')}`);
    await expect.poll(() => processesOf(dataDir), { timeout: 5000 }).toEqual([]);
    note('no PostgreSQL, Valkey or ffmpeg process of the data directory left');
    expect(unhandled(session)).toEqual([]);

    const again = await session.acde.open(APP, { timeout: 90_000 });
    await pastStartingPage(again);
    expect(await isLoggedIn(again)).toBe(true);
    await menuLink(again, 'Videos');
    await expect(videoRow(again, title)).toHaveCount(1, { timeout: 30_000 });
    note(`reopened after closing the last window: logged in, the video listed (backend starts: ${backendPids(session).length})`);
    expect(unhandled(session)).toEqual([]);
    expect(pageErrors(session)).toEqual([]);
    await expectNoErrorToast(again);
  });
}, TIMEOUT);

// A large file: 1080p H.264 at ~8 Mbit/s (under PeerTube's limit for 1080p30, so its transcoding copies the streams
// and the file the page plays is as large as the upload), made by looping a short encoded clip without re-encoding.
function makeLargeVideo(dir: string, minBytes: number): string {
  const clip = join(dir, 'large-clip.mp4');
  const big = join(dir, 'large.mp4');
  let r = Bun.spawnSync([FFMPEG, '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30:duration=20',
    '-f', 'lavfi', '-i', 'sine=frequency=330:duration=20', '-vf', 'noise=alls=40:allf=t', '-c:v', 'libx264',
    '-preset', 'ultrafast', '-b:v', '8M', '-minrate', '8M', '-maxrate', '8M', '-bufsize', '16M', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k', '-shortest', clip], { stderr: 'pipe' });
  if (r.exitCode !== 0) throw new Error(`ffmpeg (clip) failed: ${r.stderr.toString()}`);
  const loops = Math.ceil(minBytes / statSync(clip).size);
  r = Bun.spawnSync([FFMPEG, '-v', 'error', '-y', '-stream_loop', String(loops - 1), '-i', clip, '-c', 'copy',
    '-movflags', '+faststart', big], { stderr: 'pipe' });
  if (r.exitCode !== 0) throw new Error(`ffmpeg (loop) failed: ${r.stderr.toString()}`);
  return big;
}

// Samples the runtime's resident memory and whether the app window is in the window table, about once a second, so a
// window that goes away (or memory that runs off) shows when and at what size. `stop()` ends it and returns the samples.
function sampler(session: AppSession, pid: number | undefined) {
  const samples: { t: number; rss: number; open: boolean }[] = [];
  const t0 = Date.now();
  let running = true;
  const loop = (async () => {
    while (running) {
      const open = await session.app.isOpen().catch(() => false);
      samples.push({ t: Date.now() - t0, rss: rssMb(pid), open });
      await new Promise(r => setTimeout(r, 1000));
    }
  })();
  return {
    samples,
    summary: () => {
      const max = samples.reduce((m, s) => Math.max(m, s.rss || 0), 0);
      // A full navigation takes the window out of the window table for a moment (see afterReload in e2e/helpers.ts):
      // single misses are expected; a long run of them would be a window that went away.
      let run = 0, longest = 0;
      for (const s of samples) { run = s.open ? 0 : run + 1; longest = Math.max(longest, run); }
      return `${samples.length} samples, runtime max ${max} MB, ${samples.filter(s => !s.open).length} sample(s) during a` +
        ` navigation gap, longest absence ${longest} sample(s)`;
    },
    tail: (n = 15) => samples.slice(-n).map(s => `+${s.t}ms ${s.rss}MB ${s.open ? 'open' : 'absent'}`).join(' | '),
    stop: async () => { running = false; await loop; },
  };
}

// PEERTUBE_LARGE_RUNS=N repeats the large-upload test N times, each in a fresh data directory (a repro loop for the
// window that once went away after a large upload); the default is once.
const LARGE_RUNS = Number(process.env.PEERTUBE_LARGE_RUNS ?? '1');

test.if(ENABLED)('a 200 MB upload completes and plays', async ({ home }) => {
  const t0 = Date.now();
  const file = makeLargeVideo(home, 210 * 1024 * 1024);
  const size = statSync(file).size;
  note(`large file: ${(size / 1048576).toFixed(0)} MB, made in ${Date.now() - t0} ms`);
  expect(size).toBeGreaterThanOrEqual(200 * 1024 * 1024);
  for (let run = 1; run <= LARGE_RUNS; run++) {
    const runHome = LARGE_RUNS > 1 ? join(home, `run-${run}`) : home;
    mkdirSync(runHome, { recursive: true });
    if (LARGE_RUNS > 1) note(`--- large run ${run}/${LARGE_RUNS}`);
    await largeRun(runHome, file, size, `Large video ${RUN}${LARGE_RUNS > 1 ? ` ${run}` : ''}`);
    if (LARGE_RUNS > 1) rmSync(runHome, { recursive: true, force: true });
  }
}, TIMEOUT * Math.max(1, LARGE_RUNS));

async function largeRun(home: string, file: string, size: number, title: string): Promise<void> {
  await withApp(home, async session => {
    const { app } = session;
    await ensureAdmin(app);
    const runtime = runtimePid(home);
    const watchdog = sampler(session, runtime);
    try {
      note(`runtime pid ${runtime}: ${rssMb(runtime)} MB resident before the upload`);
      const t1 = Date.now();
      const watch = await uploadVideo(session, file, title);
      note(`upload of ${(size / 1048576).toFixed(0)} MB done and saved in ${Date.now() - t1} ms; runtime ${rssMb(runtime)} MB`);
      const t2 = Date.now();
      note(`state: ${await waitForState(app, title, /^Published$/, 300_000)} ${Date.now() - t2} ms later`);
      const stored = backendLines(session).some(l => /Optimize transcoding job .* ended|Web Video transcoding job .* ended/.test(l));
      note(`transcoding job logged as ended: ${stored}`);

      await goto(app, watch);
      await expect(app.getByRole('heading', { name: title, level: 1 })).toBeVisible({ timeout: 30_000 });
      const t3 = Date.now();
      const playing = await expectPlaying(app, 60_000, session);
      note(`watch page: playing ${Date.now() - t3} ms after the page loaded (duration ${playing.duration.toFixed(0)} s);` +
        ` runtime ${rssMb(runtime)} MB`);
      const t4 = Date.now();
      const seek = await seekToMiddle(session);
      expect(Math.abs(seek.seeked[0] - playing.duration / 2)).toBeLessThan(playing.duration * 0.1);
      const seeked = seek.seeked[0];
      await expect.poll(async () => (await playerState(app)).currentTime, { timeout: 15_000, intervals: [100] })
        .toBeGreaterThan(seeked + 0.2);
      note(`seek: 'seeked' at ${seeked.toFixed(1)} s ${seek.ms[0]} ms after the press, playing on ${Date.now() - t4} ms after` +
        ` the seek began; runtime ${rssMb(runtime)} MB`);
      await shot(session, 'large-video-playing');
      expect(unhandled(session)).toEqual([]);
      await expectNoErrorToast(app);
    } catch (error) {
      note(`runtime and window, last samples: ${watchdog.tail()}`);
      throw error;
    } finally {
      await watchdog.stop();
      note(`watchdog: ${watchdog.summary()}`);
    }
  });
}
