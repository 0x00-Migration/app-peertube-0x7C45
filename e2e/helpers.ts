// Helpers for the end-to-end tests (e2e/*.e2e.ts and quality/*.e2e.ts, run by `acdev test`).
//
// Why the tests start their own session instead of using the `app` fixture: the fixture's web storage lives in memory
// per page load and its data directory belongs to one test, while PeerTube's flows build on each other (the password
// set in the first test is the one later tests log in with, the video uploaded in one is played and commented in the
// next) and "survives restart" needs a full quit and a new start on the same data. launchApp() starts the app inside a
// minimal desktop with HOME, XDG_DATA_HOME (so the backend's data directory, $ACDE_APP_DATA) and the web storage under
// one folder per test file (fileHome()); calling it again on that folder after close() is a restart. The fixture's own
// session stays idle on its setup page.
//
// Selectors are roles and accessible names (PeerTube's own); the file input of the upload page is reached by its name
// (the "Select the file to upload" label), with the file answered in advance (acde.chooseFiles). The video player's state is read
// from the <video> element (currentTime, readyState): that is what "plays and seeks" means.
import { Acde, expect, type AppWindow } from 'acdev/test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const PROJECT = resolve(import.meta.dir, '..');
export const APP = 'peertube';
// The administrator's password chosen on the setup page (8 to 50 characters).
export const PASSWORD = 'dopame-e2e-pw1';
export const FFMPEG = join(PROJECT, 'vendor', 'ffmpeg', 'bin', 'ffmpeg');

export interface AppSession {
  acde: Acde;
  app: AppWindow;
  home: string;
  // The backend's data directory ($ACDE_APP_DATA) of this session.
  dataDir: string;
  // Everything the session printed since it started.
  backendLog(): string;
  close(): Promise<void>;
}

// One folder per test file, shared by its tests: $PEERTUBE_E2E_HOME/<name> when that is set (scripts/quality-check.sh
// runs the tests twice on the same folders), else a new temporary folder.
export function fileHome(name: string): string {
  const root = process.env.PEERTUBE_E2E_HOME;
  if (!root) return mkdtempSync(join(tmpdir(), `pt-${name}-`));
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function dataDirOf(home: string): string {
  return join(home, 'xdg-data', 'acde', 'apps', APP);
}

// A desktop with nothing on it: it only hosts the app's windows. It logs what happens to them ("[e2e-desktop] window
// open|close|crash|hang|responsive {…}", with the runtime's reason for a crash), so a window that really goes away
// leaves a line in the session's output saying how. (A full navigation of the page sends none of these: see
// afterReload.)
function writeDesktop(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'acde.config.jsonc'), JSON.stringify({
    type: 'desktop', id: 'e2edesktop', label: 'E2E desktop', entry: 'index.html', services: {}, apps: [],
  }));
  writeFileSync(join(dir, 'index.html'),
    '<!doctype html><html><head><meta charset="utf-8"><title>E2E desktop</title></head><body>' +
    '<script type="module" src="./watch.js"></script></body></html>');
  writeFileSync(join(dir, 'watch.js'), `import { windows } from 'acde:windows';
for (const type of ['open', 'close', 'crash', 'hang', 'responsive']) {
  windows.on(type, e => console.log('[e2e-desktop] window ' + type + ' ' + JSON.stringify(e)));
}
`);
}

// Starts the app (backend and one window) with everything under `home`. `env` adds to the session's environment.
// `dirs`: the projects the session runs (default: this one; [] runs only what is installed under XDG_DATA_HOME).
export async function launchApp(home: string, env: Record<string, string> = {}, dirs: string[] = [PROJECT]):
  Promise<AppSession> {
  const desktop = join(home, 'e2e-desktop');
  const storage = join(home, 'e2e-storage');
  const xdg = join(home, 'xdg-data');
  writeDesktop(desktop);
  mkdirSync(storage, { recursive: true });
  const acde = await Acde.launch({
    dirs: [...dirs, desktop],
    desktop,
    headless: true,
    force: true,
    env: { HOME: home, ACDE_STORAGE: storage, XDG_DATA_HOME: xdg, ...env },
  });
  let closed = false;
  try {
    const app = await acde.open(APP, { timeout: 90_000 });
    await pastStartingPage(app);
    return {
      acde,
      app,
      home,
      dataDir: join((env.XDG_DATA_HOME ?? xdg), 'acde', 'apps', APP),
      backendLog: () => logText(acde),
      close: async () => {
        if (closed) return;
        closed = true;
        await acde.close();
        saveLog(acde);
      },
    };
  } catch (error) {
    await acde.close();
    saveLog(acde);
    throw error;
  }
}

// The backend listens at once with a "starting" page (src/backend/starting.ts) that reloads itself into the setup page
// or PeerTube's once that answers. Waits for that: the window shows the setup page or PeerTube's client, loaded.
export async function pastStartingPage(app: AppWindow, timeoutMs = 90_000): Promise<void> {
  const t0 = Date.now();
  await afterReload(app, () => expect.poll(() => app.evaluate<boolean>(`document.readyState === 'complete' &&
    !document.getElementById('acde-peertube-starting') &&
    (document.title.includes('Set the administrator password') || !!document.querySelector('script[src*="/client/"]'))`),
  { timeout: timeoutMs, intervals: [200] }).toBe(true), timeoutMs + 30_000);
  console.log(`app page ready ${Date.now() - t0} ms after the window opened`);
}

// Runs `body` with a session on `home`; the session is closed even when the test fails, with evidence kept first.
export async function withApp(home: string, body: (session: AppSession) => Promise<void>,
  env: Record<string, string> = {}): Promise<void> {
  const session = await launchApp(home, env);
  try {
    await body(session);
  } catch (error) {
    await keepEvidence(session);
    throw error;
  } finally {
    await session.close();
  }
}

// The whole output of the session, written to $PEERTUBE_E2E_LOGS (a folder) when it is set, once the session has
// ended (so the backend's shutdown lines are in it). scripts/quality-check.sh reads these.
function saveLog(acde: Acde): void {
  const root = process.env.PEERTUBE_E2E_LOGS;
  if (!root) return;
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 6)}.log`), logText(acde));
}

// The session's output. acdev/test keeps it in `logs` (not in its typed API): if that ever changes, fail loudly rather
// than let every log check pass on an empty text.
function logText(acde: Acde): string {
  const logs = (acde as unknown as { logs?: { tail?: (n: number) => { text: string } } }).logs;
  if (!logs?.tail) throw new Error('acdev/test: the session has no logs.tail(); the log checks cannot run');
  return logs.tail(1_000_000).text;
}

// On a failure, what the test's own session showed (acdev test keeps evidence of the fixture's session only). Written
// to $PEERTUBE_E2E_EVIDENCE (a folder) when it is set.
export async function keepEvidence(session: AppSession): Promise<void> {
  const root = process.env.PEERTUBE_E2E_EVIDENCE;
  if (!root) return;
  const dir = join(root, `${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  try {
    await session.acde.screen({ path: join(dir, 'screen.png') });
    writeFileSync(join(dir, 'snapshot.txt'), (await session.acde.snapshot()).text);
  } catch (error) {
    writeFileSync(join(dir, 'error.txt'), String(error));
  }
  writeFileSync(join(dir, 'output.log'), session.backendLog());
  console.log(`evidence of the app session: ${dir}`);
}

// The backend lines of the log (the runtime prefixes them with "[peertube#backend]").
export function backendLines(session: AppSession): string[] {
  return session.backendLog().split('\n').filter(line => line.includes(`${APP}#backend`));
}

// Unhandled rejections and uncaught exceptions: src/server.ts logs them as "[peertube] unhandled rejection:" and
// "[peertube] uncaught exception:".
export function unhandled(session: AppSession): string[] {
  return backendLines(session).filter(line => /unhandled rejection|uncaught exception/i.test(line));
}

// PeerTube shows a failed request or a refused action as a PrimeNG error toast (top right, gone after a few seconds):
// none may be on the page. Its text is in the failure message.
export async function expectNoErrorToast(app: AppWindow): Promise<void> {
  const toasts = await app.evaluate<string[]>(
    "[...document.querySelectorAll('.p-toast-message-error')].map(t => t.textContent.replace(/\\s+/g, ' ').trim())");
  expect(toasts).toEqual([]);
}

// Uncaught errors and unhandled rejections of the pages.
export function pageErrors(session: AppSession): string[] {
  return session.backendLog().split('\n').filter(line => /page error|[Uu]nhandled rejection/.test(line))
    .filter(line => !line.includes(`${APP}#backend`));
}

// The backend's process ids, from the runtime's "[peertube#backend] started (pid N, …)" lines.
export function backendPids(session: AppSession): number[] {
  return [...session.backendLog().matchAll(new RegExp(`\\[${APP}#backend\\] started \\(pid (\\d+)`, 'g'))]
    .map(m => Number(m[1]));
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Processes that belong to a data directory: PostgreSQL and Valkey run with their working directory in it (pg/,
// valkey/), ffmpeg with its files on the command line.
export function processesOf(dataDir: string): string[] {
  const found: string[] = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    try {
      const cwd = readlinkSync(`/proc/${name}/cwd`);
      const cmd = readFileSync(`/proc/${name}/cmdline`, 'utf8').replaceAll('\0', ' ').trim();
      if (cwd.startsWith(dataDir) || (cmd.includes(dataDir) && /postgres|valkey|ffmpeg|ffprobe/.test(cmd))) {
        found.push(`${name} ${cmd.slice(0, 160)}`);
      }
    } catch {
      // gone meanwhile, or not ours
    }
  }
  return found;
}

// Names: letters, digits and _ (channel handles allow no more). One run id per test process.
export const RUN = Date.now().toString(36).slice(-6) + Math.random().toString(36).slice(2, 4);

// A test video made with the bundled ffmpeg: `seconds` of a test pattern with a tone, H.264 + AAC, 640x360.
export function makeVideo(path: string, seconds: number): string {
  if (existsSync(path)) return path;
  const r = Bun.spawnSync([FFMPEG, '-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc=size=640x360:rate=25:duration=${seconds}`,
    '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`, '-c:v', 'libx264', '-preset', 'ultrafast',
    '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', path], { stderr: 'pipe' });
  if (r.exitCode !== 0) throw new Error(`ffmpeg failed: ${r.stderr.toString()}`);
  return path;
}

// Runs `check` (an assertion) until it passes while the page may be reloading: a locator used during a reload fails
// at once with "the page went away"; that is retried, anything else is thrown.
// Runs `check` again while it fails only because the page was reloading or navigating.
//
// During every full navigation (location.assign, a reload) the runtime takes the app's window out of its window table
// until the new document starts loading: `app.isOpen()` is false and `acde.windows()` lists only the desktop for
// ~0.1–0.3 s (over 1 s on a loaded machine), then the same window (same id) is back. No close/crash event is sent.
// A request that lands in that gap fails ("the page went away", "no window w1"). Measured in the flake investigation
// (.superpowers/sdd/plan/task-4-report.md): this gap, not a crash, is what made the window look "vanished" once.
// So a missing window is waited for (NAV_GAP_MS); only a window that stays away is reported, at once, as gone.
const TRANSIENT = /page went away|no window w\d+|closed the connection|loaded another document/i;
const NAV_GAP_MS = 10_000;

export async function afterReload(app: AppWindow, check: () => Promise<unknown>, timeoutMs = 60_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try {
      await check();
      return;
    } catch (error) {
      const navigating = TRANSIENT.test(String(error));
      const open = await windowBack(app);
      if (!open) throw new Error(`the app window is gone (absent for ${NAV_GAP_MS} ms, not a navigation): ${String(error)}`);
      if (!navigating || Date.now() > end) throw error;
      await new Promise(r => setTimeout(r, 500));
    }
  }
}

// Whether the app's window is in the window table, waiting out a navigation's gap.
async function windowBack(app: AppWindow): Promise<boolean> {
  const end = Date.now() + NAV_GAP_MS;
  for (;;) {
    if (await app.isOpen().catch(() => false)) return true;
    if (Date.now() > end) return false;
    await new Promise(r => setTimeout(r, 100));
  }
}

// Loads a path of the app in the window (as typing it in a browser's address bar would; the app has no address bar,
// so a test reaches a page it already found through the UI, such as a video's watch page, this way).
// The old document is marked first, so the wait below cannot pass on it (a reload of the same path looked done at once).
export async function goto(app: AppWindow, path: string): Promise<void> {
  try {
    await app.evaluate(`window.__dopameOldDocument = true; location.assign(${JSON.stringify(path)})`);
  } catch (error) {
    if (!TRANSIENT.test(String(error))) throw error;
  }
  await afterReload(app, () => expect.poll(() => app.evaluate<string>(
    '(window.__dopameOldDocument ? "old|" : "") + location.pathname + "|" + document.readyState'),
  { timeout: 30_000 }).toBe(`${path.split('?')[0]}|complete`));
}

// PeerTube's own pages (not the setup page): the top bar's search box is there on every page.
export function peertubeShown(app: AppWindow) {
  return app.getByRole('searchbox', { name: 'Search videos, playlists, channels…' });
}

// The first start shows our setup page (src/setup/index.html); it sets root's password and starts PeerTube. Returns
// whether the setup page was there (false on a data directory where root exists already).
export async function setAdminPasswordIfAsked(app: AppWindow): Promise<boolean> {
  const setup = app.getByRole('heading', { name: '欢迎使用 PeerTube', level: 1 });
  await expect(setup.or(peertubeShown(app)).or(welcomeButton(app))).toBeVisible({ timeout: 90_000 });
  if (!(await setup.isVisible())) {
    await dismissWelcome(app);
    return false;
  }
  await app.getByRole('textbox', { name: '密码 / Password' }).fill(PASSWORD);
  await app.getByRole('textbox', { name: '再输一次 / Repeat it' }).fill(PASSWORD);
  await app.getByRole('button', { name: '设置并启动 / Set and start' }).click();
  // The page turns into PeerTube's once it listens (the first start runs the migrations: seconds).
  await afterReload(app, () => expect(peertubeShown(app)).toBeVisible({ timeout: 90_000 }), 120_000);
  return true;
}

export function userMenu(app: AppWindow) {
  return app.getByRole('button', { name: /^r root @root$/ });
}

// Logged in or not, once PeerTube's page is up (the welcome dialog, which covers the page, closed first).
export async function isLoggedIn(app: AppWindow): Promise<boolean> {
  const login = app.getByRole('link', { name: 'Login', exact: true });
  await expect(userMenu(app).or(login).or(welcomeButton(app))).toBeVisible({ timeout: 60_000 });
  await dismissWelcome(app);
  await expect(userMenu(app).or(login)).toBeVisible({ timeout: 30_000 });
  return userMenu(app).isVisible();
}

export async function logIn(app: AppWindow, password = PASSWORD): Promise<void> {
  await app.getByRole('link', { name: 'Login', exact: true }).click();
  await expect(app.getByRole('heading', { name: 'Login on PeerTube', level: 1 })).toBeVisible();
  await app.getByRole('textbox', { name: 'Username or email address' }).fill('root');
  await app.getByRole('textbox', { name: 'Password', exact: true }).fill(password);
  await app.getByRole('button', { name: 'Login', exact: true }).click();
  // The first logins of root open the welcome dialog over the page.
  await expect(userMenu(app).or(welcomeButton(app))).toBeVisible({ timeout: 30_000 });
  await dismissWelcome(app);
  await expect(userMenu(app)).toBeVisible({ timeout: 30_000 });
}

// The "Welcome to PeerTube dear administrator!" dialog of root's first logins (until it is told not to come back).
export function welcomeButton(app: AppWindow) {
  return app.getByRole('button', { name: 'Do not display again' });
}

// Closes the welcome dialog with "Do not display again" when it is open (it opens a moment after the page).
export async function dismissWelcome(app: AppWindow, waitMs = 1500): Promise<void> {
  const never = welcomeButton(app);
  try {
    await expect(never).toBeVisible({ timeout: waitMs });
  } catch {
    return;
  }
  await never.click();
  await expect(never).toHaveCount(0, { timeout: 10_000 });
}

export async function logOut(app: AppWindow): Promise<void> {
  await userMenu(app).click();
  await app.getByRole('button', { name: 'Log out', exact: true }).click();
  await afterReload(app, () => expect(app.getByRole('link', { name: 'Login', exact: true })).toBeVisible({ timeout: 30_000 }));
}

// Logged in as root, on PeerTube's pages: sets the password on a fresh data directory, logs in when logged out.
export async function ensureAdmin(app: AppWindow): Promise<void> {
  await setAdminPasswordIfAsked(app);
  if (!(await isLoggedIn(app))) await logIn(app);
  await dismissWelcome(app);
}

// A link of the lateral menu ("Publish", "Videos", "Channels", "Playlists"). On narrow windows the menu is collapsed
// to icons; the links keep their names.
export async function menuLink(app: AppWindow, name: string): Promise<void> {
  await app.getByRole('navigation', { name: 'Main menu' }).getByRole('link', { name, exact: true }).click();
}

// The publish page's "Select the file to upload … Browse" control: a transparent file input over its label, which the
// runtime's role tree leaves out; the label (PeerTube's .button-file) is clicked, as a person would.
export function fileButton(app: AppWindow) {
  return app.getByRole('tabpanel', { name: 'Upload a file' }).locator('.button-file').first();
}

// Uploads `file` through the publish page (Publish → "Select the file to upload", answered by acde.chooseFiles),
// names it `title` and saves. Returns the watch page's path. Does not wait for the transcoding.
export async function uploadVideo(session: AppSession, file: string, title: string): Promise<string> {
  const { app, acde } = session;
  await menuLink(app, 'Publish');
  const select = fileButton(app);
  await expect(select).toBeVisible({ timeout: 30_000 });
  await acde.chooseFiles([file]);
  await select.click();
  await expect(app.getByText(/^File uploaded!/)).toBeVisible({ timeout: 120_000 });
  await app.getByRole('textbox', { name: 'Video title' }).fill(title);
  const save = app.getByRole('button', { name: 'Save', exact: true });
  await save.click();
  await expect(save).toBeDisabled({ timeout: 30_000 });
  const watch = app.getByRole('link', { name: 'Watch the video' });
  const href = await watch.evaluate(element => element.getAttribute('href'));
  if (!href) throw new Error('no "Watch the video" link');
  return href;
}

// The "My videos" table row of a video, by its title.
export function videoRow(app: AppWindow, title: string) {
  return app.getByRole('row').filter({ has: app.getByRole('link', { name: title, exact: true }) });
}

// Waits on "My videos" until the video's State is `state` (default "Published": transcoded and public), reloading the
// table as a person would (PeerTube does not refresh it by itself).
export async function waitForState(app: AppWindow, title: string, state: RegExp = /^Published$/, timeoutMs = 120_000) {
  await menuLink(app, 'Videos');
  const heading = app.getByRole('heading', { name: 'My videos', level: 1 });
  await afterReload(app, () => expect(heading).toBeVisible({ timeout: 30_000 }));
  const path = await app.evaluate<string>('location.pathname');
  const end = Date.now() + timeoutMs;
  for (;;) {
    let found = '';
    await afterReload(app, async () => {
      const row = videoRow(app, title);
      await expect(row).toHaveCount(1, { timeout: 30_000 });
      const cell = row.getByRole('cell').filter({ hasText: state });
      found = await cell.count() > 0 ? (await cell.first().textContent()).trim() : '';
      if (!found && Date.now() > end) {
        throw new Error(`"${title}" not ${state} after ${timeoutMs} ms: ${await row.textContent()}`);
      }
    });
    if (found) return found;
    await new Promise(r => setTimeout(r, 2000));
    // A reload of this page (app.reload() would load the app's entry, "/", again).
    await goto(app, path);
    await afterReload(app, () => expect(heading).toBeVisible({ timeout: 30_000 }));
  }
}

export interface PlayerState { paused: boolean; readyState: number; currentTime: number; duration: number; error: number | null }

export function playerState(app: AppWindow): Promise<PlayerState> {
  return app.evaluate<PlayerState>(`(() => { const v = document.querySelector('video');
    return v ? { paused: v.paused, readyState: v.readyState, currentTime: v.currentTime, duration: v.duration,
      error: v.error && v.error.code } : null })()`);
}

// The watch page plays: the <video> has data (readyState ≥ 3) and its time moves on.
export async function expectPlaying(app: AppWindow, timeoutMs = 30_000, session?: AppSession): Promise<PlayerState> {
  try {
    await expect.poll(async () => (await playerState(app))?.readyState ?? 0, { timeout: timeoutMs }).toBeGreaterThanOrEqual(3);
  } catch (error) {
    const why = await app.evaluate<string>(`(() => { const v = document.querySelector('video');
      const p = document.querySelector('.video-js');
      const b = v ? Array.from({ length: v.buffered.length }, (_, i) => [v.buffered.start(i), v.buffered.end(i)]) : null;
      return JSON.stringify({ src: v && v.currentSrc, srcAttr: v && v.getAttribute('src'), networkState: v && v.networkState,
        readyState: v && v.readyState, buffered: b, error: v && v.error && v.error.code, player: p && p.className,
        sources: v && v.querySelectorAll('source').length }); })()`)
      .catch(e => String(e));
    const errors = session ? pageErrors(session) : [];
    throw new Error(`the video did not load: ${why}\npage errors: ${JSON.stringify(errors)}\n${String(error)}`);
  }
  const first = await playerState(app);
  if (first.paused) {
    // Autoplay may be refused: the big play button, as a person would.
    await app.getByRole('region', { name: 'Video Player' }).click();
  }
  const t0 = (await playerState(app)).currentTime;
  await expect.poll(async () => (await playerState(app)).currentTime, { timeout: 10_000 }).toBeGreaterThan(t0 + 0.5);
  return playerState(app);
}

// Seeks with the player's progress bar: the pointer moved onto the player (which shows the control bar), a rest, then
// a press and release in the middle of the bar. Raw events at the bar's place, in one run with the rest inside it (the
// sequence that seeks every time; the bar is out of the role tree while the control bar is faded out). Returns the
// 'seeked' events the <video> fired: "time@ms after the press".
export async function seekToMiddle(session: AppSession): Promise<{ seeked: number[]; ms: number[] }> {
  const { app, acde } = session;
  await app.evaluate(`(() => { const v = document.querySelector('video'); window.__dopameSeeks = [];
    v.addEventListener('seeked', () => window.__dopameSeeks.push([v.currentTime, performance.now()])); })()`);
  const box = await app.locator('.vjs-progress-holder').first().evaluate(element => {
    const r = element.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  });
  if (!box.width) throw new Error('the progress bar has no size');
  const x = Math.round(box.x + box.width / 2);
  const y = Math.round(box.y + box.height / 2);
  const t0 = await app.evaluate<number>('performance.now()');
  await acde.input(APP, [
    { type: 'move', x, y: y - 120 }, { type: 'move', x, y }, { type: 'wait', ms: 300 } as never,
    { type: 'down', x, y }, { type: 'up', x, y },
  ]);
  await expect.poll(() => app.evaluate<number>('window.__dopameSeeks.length'), { timeout: 15_000, intervals: [100] })
    .toBeGreaterThan(0);
  const seeks = await app.evaluate<[number, number][]>('window.__dopameSeeks');
  return { seeked: seeks.map(s => s[0]), ms: seeks.map(s => Math.round(s[1] - t0 - 300)) };
}
