// The package as `acdev install` put it on this machine, opened the way the Dopame desktop opens an app: a session
// that runs no project, only an empty desktop, with the XDG_DATA_HOME the package was installed into. Skipped unless
// PEERTUBE_INSTALLED_XDG names that folder (see docs/superpowers/notes/quality-evidence.md, "Fresh clone, build,
// install"):
//
//   (cd <clone> && XDG_DATA_HOME=<xdg> acdev install)
//   PEERTUBE_INSTALLED_XDG=<xdg> acdev test quality/installed.e2e.ts --timeout 400000
//
// On a fresh install: the setup page, root's password, log in, upload a small video, wait until it is published,
// quit; reopen: still logged in, the video still there and playing.
import { expect, test } from 'acdev/test';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  APP, ensureAdmin, expectPlaying, goto, isLoggedIn, keepEvidence, launchApp, makeVideo, RUN, setAdminPasswordIfAsked,
  unhandled, uploadVideo, waitForState, type AppSession,
} from '../e2e/helpers';

const XDG = process.env.PEERTUBE_INSTALLED_XDG;
const TIMEOUT = 400_000;

function note(text: string): void {
  for (const line of text.split('\n')) console.log(`installed: ${line}`);
}

// The backend's command line: proof that the session ran the installed copy, not a project.
function backendCommand(session: AppSession): string {
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const cmd = readFileSync(`/proc/${name}/cmdline`, 'utf8').replaceAll('\0', ' ');
      if (cmd.includes(`/acde/packages/${APP}/backend/src/server.js`)) return cmd.trim();
    } catch {
      // gone meanwhile
    }
  }
  return `(no backend of ${session.home})`;
}

async function withInstalled(home: string, body: (s: AppSession) => Promise<void>): Promise<void> {
  const session = await launchApp(home, { XDG_DATA_HOME: XDG! }, []);
  try {
    await body(session);
  } catch (error) {
    await keepEvidence(session);
    throw error;
  } finally {
    await session.close();
  }
}

test.if(Boolean(XDG))('the installed package sets up, uploads, and keeps its data across a quit', async ({ home }) => {
  expect(existsSync(join(XDG!, 'acde', 'packages', APP, 'acde.json')) || existsSync(join(XDG!, 'acde', 'packages', APP)))
    .toBe(true);
  const out = process.env.PEERTUBE_QUALITY_OUT;
  if (out) mkdirSync(out, { recursive: true });
  const title = `Installed video ${RUN}`;
  let watch = '';
  await withInstalled(home, async session => {
    const { app } = session;
    note(`backend: ${backendCommand(session)}`);
    expect(backendCommand(session)).toContain(join(XDG!, 'acde', 'packages', APP));
    expect(await setAdminPasswordIfAsked(app)).toBe(true);
    note('setup page shown, password set, PeerTube started');
    await ensureAdmin(app);
    watch = await uploadVideo(session, makeVideo(join(home, 'installed-10s.mp4'), 10), title);
    const t0 = Date.now();
    note(`uploaded "${title}": ${await waitForState(app, title)} after ${Date.now() - t0} ms`);
    if (out) await app.screenshot({ path: join(out, 'installed-published.png') });
    expect(unhandled(session)).toEqual([]);
  });
  await withInstalled(home, async session => {
    const { app } = session;
    expect(await isLoggedIn(app)).toBe(true);
    await goto(app, watch);
    await expect(app.getByRole('heading', { name: title, level: 1 })).toBeVisible({ timeout: 30_000 });
    const playing = await expectPlaying(app, 30_000, session);
    note(`after quit and reopen: logged in, "${title}" plays (t=${playing.currentTime.toFixed(2)} s)`);
    if (out) await app.screenshot({ path: join(out, 'installed-reopened.png') });
    expect(unhandled(session)).toEqual([]);
  });
}, TIMEOUT);
