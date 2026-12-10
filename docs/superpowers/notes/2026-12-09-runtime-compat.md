# Runtime compatibility (Task 3)

Problems found while driving the five core features in `acdev dev --headless` (acdev 1.2.3, runtime `acde/1.1.1`),
each with a repro in the page (`acdev eval`) and the fix. Habitica's notes
(`../app-habitica-0x7C45/docs/superpowers/notes/2026-12-04-runtime-compat.md`) list the other known quirks (no
Service Worker / MediaSource, `confirm()` false, `display: contents`, cross-origin keep-alive hang); none of those
showed up in the PeerTube flows below.

## Where the client fixes live

The client is the prebuilt release, not patched. Its fixes are in `src/client-fixes/head/` (`*.js`, `*.css`) and
`scripts/head-fixes.ts` (run by `postinstall.sh` after `web-public.sh`) inlines them, in file-name order, between
`<!-- dopame head fixes … -->` markers right after `<meta charset>` of `upstream/client/dist/<locale>/index.html` and
`upstream/client/dist/standalone/videos/embed.html`, the pages PeerTube serves. So they run before every script of the client, and they cannot be lost from the admin UI.

`instance.customizations.javascript` (Task 2's `src/client-fixes/*.js` in `production.yaml`; that plumbing was removed in
the final fix wave, so the admin's Customizations form is the admin's alone again) was not used for them:

- the client `eval()`s it only after Angular has booted and loaded `/api/v1/config`: too late for the zone.js fix (1);
- saving the admin "Customizations" form writes `instance.customizations` to `local-production.json`, which overrides
  `production.yaml` from then on. Checked: with the customizations emptied through `PUT /api/v1/config/custom` (what
  the form does) and a reload, the page still has `data-dopame=1`, a working `MutationObserver` and the modal fix.

## 1. Non-enumerable DOM members: `top.observe is not a function`, dead video player

**Symptom.** Every page logged `TypeError: top.observe is not a function at Frame.followScheme (acde-runtime:/page.js)`.
Separately, the watch page showed a black player without controls; the video never started.

**Evidence.**

- `Frame.followScheme` (the runtime's own code, after the page loaded) does `new page.MutationObserver(cb).observe(…)`.
- `window.MutationObserver` was zone.js's stand-in (`__zone_symbol__MutationObserver` is the original):
  `Object.getOwnPropertyNames(MutationObserver.prototype)` → `["constructor"]`; the original has `observe`,
  `disconnect`, `takeRecords`, all with `enumerable: false`; `for (k in new Original(cb))` lists nothing.
  `IntersectionObserver` and `FileReader` stand-ins had no methods either (FileReader: no `readAsArrayBuffer`, no
  `addEventListener`). `ResizeObserver` (not wrapped by zone.js) was fine.
- zone.js `patchClass()` copies an instance's members found with `for…in`; WebIDL members are enumerable in browsers.
- `for (k in new Event('x'))` → only `NONE, CAPTURING_PHASE, AT_TARGET, BUBBLING_PHASE`:
  `Object.getOwnPropertyDescriptor(Event.prototype, 'type').enumerable === false`.
- video.js copies each DOM event with `for…in` (`fixEvent`) and looks its handlers up by `event.type`, which the copy
  lacked: a `loadstart` dispatched on the `<video>` reached a plain listener but none of video.js's
  (`player.tech_.trigger('loadstart')` did, and started playback). The player waited for `loadstart` to autoplay
  (`waitToPlay_` set) forever.

**Root cause.** Runtime: methods and attributes of DOM interfaces (Event and the observer classes at least) are not
enumerable, unlike browsers (WebIDL). Not zone.js, not a missing observer class.

**Fix.** `head/10-enumerable-dom-members.js`: before any client script, the members of the prototypes of `Event`, every
`*Event` interface, `MutationObserver`, `WebKitMutationObserver`, `IntersectionObserver`, `FileReader` and their bases
(`EventTarget`) are made enumerable. ECMAScript built-ins are not touched.

**After.** No console errors on any page (`acdev console --level errors` empty through the whole run); the stand-ins have
their methods; the watch page autoplays (`paused: false`, `readyState: 4`, `currentTime` advancing) and the control bar
reacts to the mouse.

## 2. Modals drawn below the window

**Symptom.** After the first admin login the page only dimmed; the "Welcome to PeerTube, dear administrator" dialog
was not visible (it is in the accessibility tree).

**Evidence.** The `.modal-dialog` was at `y = 896` in an 868 px high window; a `<div>` prepended to the
`ngb-modal-window` landed at `y = 868`. PeerTube's CSS has `@media (min-width: 800px) { .modal:before { vertical-align:
middle; content: " "; height: 100% } }` (no `display`, so inline). Repro: a box whose `::before` is
`content: " "; height: 300px` puts its first child at `offsetTop` 300 (browsers: 0; an inline `<span style="height:
300px"> </span>` gives 0 in the runtime too); with `content: none` still 300; with `display: none` 0.

**Root cause.** Runtime: an inline `::before` gets its `height` (and is generated even with `content: none`).

**Fix.** `head/20-modal-before.css`: `.modal::before { display: none !important }` (Bootstrap's
`.modal-dialog-centered` centers the dialog anyway). After: dialog at `y = 28`, drawn (screenshot
`f1-welcome-modal.png`); confirms and the playlist dropdown are visible.

## 3. Collapsed menu covering the page

**Symptom.** The publish page (it collapses the left menu) showed only the menu icons across the full width; the upload
button was under it (`act` → "covered by another element").

**Evidence.** `.menu-container.collapsed` is `position: fixed; width: auto` (shrink-to-fit) and was 1440 px wide. Hiding
the Publish button made it 52 px. The button's `<a class="action-button">` is `display: inline-block; width: 100%`.
Repro: `<div style="position:fixed"><a style="display:inline-block;width:100%">hi</a></div>` is 1440 px wide in the
runtime (a block child with `width: 100%` gives 13 px, as in browsers).

**Root cause.** Runtime: a percentage width of an inline-block counts as the window width when the container's
shrink-to-fit width is measured (browsers treat it as auto there).

**Fix.** `head/30-collapsed-menu.css`: in the collapsed menu that button is `width: auto`. After: menu 52 px, upload
form usable (screenshot `f2-upload-page.png`).

## 4. File chooser never opens from "Select the file to upload"

**Symptom.** `acdev choose open <file>` then a click on the button: `click` reached the input, but no `change`, no file.

**Evidence.** The input is PeerTube's `.button-file input[type=file]`: transparent, absolute over the button,
`font-size: 100px`. A test input of the same size: plain → picker answered, `change` with 1 file; `opacity: 0` → works;
`text-align: end` → works; `font-size: 100px` → `click` only, at any point of the input (4 positions tried).

**Root cause.** Runtime: a click on a file input with a large font size does not open the chooser (probably the click
must land on the input's inner Browse button, which that font size moves out of the box).

**Fix.** `head/40-file-input.css`: `font-size: 1rem` for those inputs (they stay transparent over the button). After:
the same click opens the chooser, the upload starts at once (`?publishedId=…`). This also covers the avatar, banner,
thumbnail and caption buttons, which use the same class.

## 5. Fonts 404 below `/`

`index.html` inlines critical CSS with `url("./media/SourceSans3VF-….woff2")`; the runtime ignores `<base href>`, so on
`/w/<id>` it asked for `/w/media/…` (404, two console errors per watch page load). `scripts/web-public.sh` now makes
those URLs absolute (`/client/<locale>/media/…`) along with the script and style URLs, and fails if a relative
`url("./…")` is left.

## 6. External links

Links to other sites are `<a target="_blank">`. The runtime hands such a link to a browser app (`window.openUrl`); a
session without one (single-app `acdev dev`) refuses: `window.openUrl: acdev: window.openUrl is not supported in this
session`. A link without a target would navigate the app window away from PeerTube.
`head/50-external-links.js` (runtime only, by user agent): a plain left (or middle, `auxclick`) click on a link to another origin (or
`mailto:`) and `window.open(<other origin>)` go to `acde:open` `open({ kind: 'open-link', url })` (capability
`openFiles`, as Habitica's patch 0010), which opens the system's default browser; if that rejects, the old
`window.open()` path runs (inside try/catch: if it throws too, a warning is logged; `test/external-links.test.ts`). Checked in the headless session: a click on "Discover more platforms" leaves the window on
PeerTube and calls `acde:open`, which this session also refuses (`apps.open is not supported in this session`, logged as a
warning); the browser itself opening is to be checked on Dopame OS (Task 4's VM check). Same-origin `target=_blank` links
("Watch the video") load in the same window, which is fine.

## 7. Frames cannot load pages from the app's backend (not fixable in the app)

Share → Embed shows a preview `<iframe src="http://acde.local/videos/embed/<id>">`. In the runtime the frame shows
`http://acde.local/videos/embed/<id>: Failed to fetch`. Probe (final fix wave, a test that appended frames to a
PeerTube page): frames of `/videos/embed/<id>` (relative and absolute), `/api/v1/config/about` and `about:blank` all log
`W acde-frame js: acde-dom: GET <url>: no network; refused`; a frame of an app public file
(`/client/standalone/videos/test-embed.html`) loads and runs, but its own frame of `/videos/embed/test-embed.html` is
refused the same way. So frame documents are fetched as network requests, not through the app's backend.
The embed page itself carries the head fixes (`scripts/head-fixes.ts` injects them into
`standalone/videos/embed.html`) and plays when opened as the window's page (e2e `plays and seeks`).
Report text for the runtime: "In an app window, an `<iframe>` whose `src` is served by the app's backend (same origin
as the page, e.g. `/videos/embed/<id>`) does not load: `acde-dom: GET …: no network; refused`, and the frame shows
'Failed to fetch'. `fetch()` of the same URL from the page works. Expected: frames of the page's origin go to the app's
backend like the page and its requests. acdev 1.2.3 / acde/1.1.1."

## 8. Dopame OS: one backend per window, restarted by every reload (found in the guest)

Found on a real Dopame OS guest (`acdev vm`, image `dopameos-20261209-1`, acdev 1.2.3-ces.7), never in `acdev dev` /
`acdev test`, which keep one backend per app.

**Symptom.** First open of the package in the guest: the window flickered between the starting page and the setup page
forever. The journal showed 53 backend starts in about two minutes: `SIGTERM: shutting down` → services stopped →
`[peertube#backend] started` → `starting page listening` → `serving the setup page` → `windowclose` / `windowopen` → …

**Evidence.**

- The manifest docs of 1.2.3-ces.7 (`skills/acdev/references/reference/manifest.md`, `backend.lifetime`): `app` is for
  host sessions only, "an acdes session keeps one per window".
- Probe app (a raw `net.Server` that answers `/hold/<ms>` after that delay), pushed to the guest:
  `location.reload()` stops the backend and starts a new one (new pid, journal `stopped` / `started`); `location.href =
  …`, `location.assign(…)`, `location.replace(location.href)` and `location.href = location.href` do not (the same
  backend answers, its uptime keeps growing). Every full navigation is a `windowclose` + `windowopen` in the journal.
- The runtime does not time out a request: a navigation held 65 s and a `fetch` held 40 s were answered normally.
- While a navigation is held the window is not on the screen (`acdev shot`: "no window of its on the screen"); a new
  window appears only with its first answer.
- The starting page reloaded itself with `location.reload()` once `/api/v1/config` answered anything but its 503; the
  setup page answers 409, so: reload → new backend → starting page → setup page listens → reload → …
- Loading PeerTube's server (`import` of `upstream/dist/server.js`) blocks the event loop for 5–8 s in the guest: the
  starting page, served from the same process, could not answer then either (a window opened 6.5 s after its
  backend's start).

**Fix.**

- `src/backend/front-door.ts`: the backend listens on the runtime's socket with a raw `net.Server` from its first
  moment and never hands that socket over. The setup page and PeerTube listen on private sockets in
  `$ACDE_APP_SOCKETS` (`pt-app.sock`; the `http.Server.prototype.listen` wrapper in `src/server.ts` turns PeerTube's
  `listen(port, host, cb)` into `listen(<path>, cb)`; the acde-listen preload passes a path through unchanged — its
  `nodeArgs()` returns null for a string that is not a number and for `{ path }`), the starting page on `pt-starting.sock`.
  Each connection is piped byte for byte (HTTP keep-alive, uploads, socket.io upgrades) to the app when it listens, else
  held until it does, at most `HOLD_MS` (2 s), then piped to the starting page. Starting-page answers close their
  connection, so its next poll goes through the front door again.
- Before PeerTube's blocking load, held connections go to the starting page at once (after waiting ≤ 1.5 s for the
  window's first request), so the window shows something; its next poll waits through the load and reaches PeerTube.
  Reopen with data: window 0.9 s after the backend's start (6.5 s before this).
- The starting page navigates with `location.replace(location.href)` instead of `location.reload()`: no restart, no
  loop, whatever the hold.
- Each window's backend runs in a sandbox of its own (own process, network and `/run` namespaces; found by the Misskey
  migration in the same guest), so the abstract-socket owner lock and the `/proc` checks of `services.ts` did not reach
  a backend started by a reload while the old one was still shutting down (the journal showed `removing a stale
  postmaster.pid` after a reload). `services.ts` now comes from app-misskey-0x7C45 commit 54e4f8a: the lock is `flock()`
  on `<dataDir>/services.lock`, the sockets are in `<dataDir>/run/`, a new owner waits (up to 10 s) for services it
  cannot see (another sandbox's) to stop answering, every service process is gone before the lock is released; a backend that reuses another's services waits (up to 10 s, `ownServices` in `src/server.ts`) for that owner to stop
  and takes them over before it loads PeerTube (PeerTube's load checks the database once and exits if it vanishes
  then); later losses are taken over in-process by `watchServices` (PeerTube's pools reconnect once it runs), and a
  failed takeover stops what is left and exits 1. The setup page keeps the starting page alive until PeerTube
  listens, so the handover after the password is held or answered by it.
- `"multiple": false`: two windows would be two PeerTube servers on one database and one socket directory.

**After (guest, fresh data directory, final build).** First open → window 2.6 s after the open (setup page; `initdb`
~1.6 s) → password → PeerTube (first start with migrations and the installer ~9 s, the setup page waits with its own
notice) → login → upload → published → play / seek → channel, playlist, comment → `location.reload()`: exactly one
backend restart, no loop → quit: no PeerTube, PostgreSQL or Valkey process left → reopen: video, channel, playlist
with its video, comment, login all there. Details and screenshots: `quality-evidence.md`, "Dopame OS guest".

Where a reload's time goes (guest journal, two reloads; the first right after the uploads and comments):

| step | after writes | without |
|---|---|---|
| SIGTERM → old backend gone (PeerTube 0.05 s, the rest PostgreSQL's shutdown checkpoint) | 1.2 s | 0.4 s |
| new backend → front door listening | 0.07 s | 0.08 s |
| → PostgreSQL and Valkey ready | 0.35 s | 0.3 s |
| window back, with the starting page (after the reload) | 1.7 s | 0.8 s |
| loading PeerTube's code (`import`, blocks the event loop; to its first log line) | ~3 s | ~3 s |
| PeerTube's own boot (config, i18n, database, Redis) → listening (after the new start) | 5.1 s | 5.2 s |
| page complete (after the reload, polled through `acdev eval`) | 8.0 s | 7.5 s |

A second pass on the final build: 11.1 s and 9.4 s (old backend gone after 1.7 s / 0.7 s; PeerTube listening 7.4 s / 6.1 s
after the new start). The window is back with the starting page within 1–4 s of the reload either way.

Trimmed already: the services get 1.5 s (was 1 s) before SIGKILL, so a slow shutdown checkpoint is not killed and the
next start no longer spends ~0.7 s ending a leftover postmaster; the window's request gets the starting page before
the blocking load instead of after it (the window was gone 7–8 s before). What remains is PeerTube's own load and boot
(~5 s), which the app cannot shorten without changing PeerTube.

A reload still restarts the backend (the runtime's design): the window goes away for the restart and comes back with
the starting page, then PeerTube. When that happens in normal use (PeerTube v8.3.2's client, searched for
`location.reload`, `location.href =`, `location.assign`): only `location.reload()` restarts, and the client calls it
only after the user changes the interface language or theme in Settings (`updateMyProfile` / `updateMyAnonymousProfile`
with a reload flag). Logging out, logging in, the setup page handing over to PeerTube (`location.replace`) and the other
full navigations (`location.href = …` to the home page, downloads with `location.assign`) do not restart the backend.
The starting page is seen on opening the app, and after that settings change.

## Observations (no fix needed)

- **Video loading.** The runtime's `<video>` fetches the whole file in one `GET` (200, 23 MB in 0.5 s for a 60 s 720p
  file), not with `Range`; PeerTube answers `Range` with 206 (`fetch` with `Range: bytes=1000-1999` → 206,
  `Content-Range: bytes 1000-1999/245623`). Seeking works (it is local data); very large files would be read whole.
- `HTMLMediaElement.currentSrc` stays `""` with `preload="none"` until loading starts (browsers set it at resource
  selection). video.js copes now that it gets its events.
- `eventPhase` at the target is reported as 3 (bubbling) instead of 2.
- Accounts show as `root@acde.local:80`: `WEBSERVER.HOST` strips only `:443` (production `REMOTE_SCHEME.HTTP` is
  `https`). Cosmetic; a one-line server patch (`sanitizeHost(…, CONFIG.WEBSERVER.SCHEME)`) would fix it — not done here
  (upstream rebuild was in use by the Task 2 fixes at the time).
- Views count as `0` right after playing: PeerTube posts `/views` (204) and aggregates them later. Not a runtime issue.
- In `acdev dev`, a change under `backend.files` (e.g. `upstream/client/dist/*/index.html` after `bun scripts/head-fixes.ts`) restarts the backend and reloads the
  window, which shows "Failed to fetch" for a moment. Development only.
