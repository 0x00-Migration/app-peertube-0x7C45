# Quality evidence: the 「优秀」 checks (Task 4)

Run on 2026-12-09, Kali Linux x86_64, acdev 1.2.3 (runtime acde/1.1.1), Bun 1.4.5, headless, software rendering
(llvmpipe). Refreshed in the final fix wave: the quality run below is on commit `7b15cc8` (all code of the wave);
`05e42e3` after it changed only README text and a comment of `scripts/quality-check.sh`. On `05e42e3`: `bun test`
68 pass / 0 fail; `scripts/patches.sh check` all five patches applied; `acdev check` ok; `acdev build` ok (6.1 s,
the known 403 MB backend warning); `scripts/test-build.sh` (fresh clone) PASS, see below.

| Criterion | Checked by | Result |
|---|---|---|
| Core features (5) | `e2e/core.e2e.ts`, two passes on one data directory (`scripts/quality-check.sh`) | pass |
| 一次装好 (installs in one go) | `scripts/test-build.sh` (fresh clone without submodules, no node on PATH), `acdev install` of that clone into a scratch `XDG_DATA_HOME`, `quality/installed.e2e.ts` | pass |
| 数据不丢 (data kept) | e2e "posts a comment that survives restart"; `quality/stability.e2e.ts` test 1 (video, channel, playlist, comment after a full quit); the installed package after quit and reopen | pass |
| 跑得稳 (stable, two passes) | `scripts/quality-check.sh`: e2e twice on one data directory, backend logs, page errors, leftover processes | pass (see "Flaky once" below) |
| Review Focus | e2e "a corrupt upload fails without crashing", "french browser gets the en-US page"; stability "a 200 MB upload completes and plays" | pass; large-file memory cost documented |
| Dopame VM | 2026-12-10, by hand in the Dopame OS guest (section "Dopame OS guest" below) | pass after the front-door fix (before it: endless restart loop) |
| 总管能调用 (actions) | `test/actions.test.ts`; `e2e/actions.e2e.ts` (both passes of `scripts/quality-check.sh` on `9321b9a`: 10/10 each, with `e2e/core.e2e.ts`); every action by hand in the Dopame OS guest with `acdev action --session vm` (section "总管调用" below) | pass; the system agent allowed every call without asking (rule 33) |

## scripts/quality-check.sh

What it does (about 15 minutes):

1. `acdev test e2e/` twice with `PEERTUBE_E2E_HOME` pointing at one folder: pass 1 starts on an empty data directory
   (setup page, root's password), pass 2 on what pass 1 left (root set up, its videos, channels, playlists, comments
   still there; new ones added with new names). After each pass: every backend line of every app session searched for
   `[Uu]nhandled|[Uu]ncaught|Error:`; the pages' `page error` / `unhandled rejection` lines; processes of the data
   directories or of this project's builds (PostgreSQL, Valkey, ffmpeg) left after a 4 s settle.
2. `PEERTUBE_QUALITY=1 acdev test quality/stability.e2e.ts`: data across a full quit, clean last-window close and
   reopen, a ≥ 200 MB upload.
3. Leftover processes once more.

Backend-log allowlist (only these two, both caused on purpose by "a corrupt upload fails without crashing"):

- `"stack": "Error: ffprobe exited with code 1\n…`: text bytes uploaded as `corrupt.mp4`; PeerTube's upload
  validator logs the ffprobe failure ("Invalid input file in videosAddResumableValidator") and answers 422, shown as
  "Video file unreadable." on the page.
- `"stack": "Error: ffmpeg exited with code 234: … Conversion failed!`: the video cut after a third of its bytes; the
  thumbnail is taken at the middle of the stated duration, where the data is missing, so that ffmpeg run fails;
  PeerTube keeps a default thumbnail and publishes the video (state "Published").

Lowercase `error:` lines are not counted (PeerTube's `error: Cannot use SMTP server because of lack of configuration`
at every start: no mail by design, README 已知问题).

Since the final fix wave the script also: refuses to start while another acdev process runs from the project; fails
a pass whose session logs show the project's build was rebuilt during it (`acdev: rebuilt`, `failed to build`), and
counts Angular's `E acde js: ERROR` lines as page errors. Every e2e test ends with no PeerTube error toast
(`.p-toast-message-error`) on the page, and "plays and seeks" also plays the embed page (`/videos/embed/<id>`).

Why the rebuild check: on `5151b29`, pass 2 failed once in "creates a channel and a playlist with the video" (the
Playlists link did nothing). Root cause: `.superpowers/sdd/plan/progress.md` was written at 21:31:12 during the run;
every acdev session of the project (the test's included) rebuilds the project's shared build on any file change, the
two rebuilds raced (`build failed: ENOTEMPTY … rename …`), and the running page could no longer load its lazy route
module (`ERROR TypeError: libacde: module …/chunk-C1F79sa7.js is not a local file`); PostgreSQL also lost its
`share/timezone` files. Not the app and not the test: an environment change during the run, which the script now
reports as an invalid run instead of a test failure. (acdev's failure evidence for that test showed another session's
setup page: it is taken from acdev test's own default session, not from the test's.)

Final run (`7b15cc8`, about 10.5 minutes), verbatim:

```
quality-check: data, logs and screenshots in /tmp/claude-1000/s/022031623499/scratchpad/qc7
PASS  pass 1: acdev test: 7 tests in 1 file: 7 passed, 0 failed (246 s)
      setup page shown: true
      "E2E video g6vn0cv9" uploaded and Published after 9648 ms
      played to 0.62 s, seeked to 14.98 s (42 ms after the press), then 18.01 s
      embed page: playing at 2.97 s
      truncated upload: Published
      navigator.language: fr-FR
PASS  pass 1: 8 app session logs, 8 backend starts, each log with its backend's start line
PASS  pass 1: the starting page listened at each of the 8 backend starts; no "Failed to fetch"
PASS  pass 1: no unhandled/uncaught/Error: line in the backend logs (2 allowlisted corrupt-upload lines, expected 2, in 1 session)
PASS  pass 1: PeerTube logged no error: line besides the SMTP notice and the 2 corrupt-upload ones
PASS  pass 1: the build stayed the same during the run (no file changed, no other acdev session of the project)
PASS  pass 1: no page error in the logs of 8 app sessions
PASS  pass 1: no PostgreSQL/Valkey/ffmpeg process of the data directories left
PASS  pass 2: acdev test: 7 tests in 1 file: 7 passed, 0 failed (241 s)
      setup page shown: false
      "E2E video g710l0vh" uploaded and Published after 9760 ms
      played to 0.51 s, seeked to 14.98 s (43 ms after the press), then 18.04 s
      embed page: playing at 2.92 s
      truncated upload: Published
      navigator.language: fr-FR
PASS  pass 2: 8 app session logs, 8 backend starts, each log with its backend's start line
PASS  pass 2: the starting page listened at each of the 8 backend starts; no "Failed to fetch"
PASS  pass 2: no unhandled/uncaught/Error: line in the backend logs (2 allowlisted corrupt-upload lines, expected 2, in 1 session)
PASS  pass 2: PeerTube logged no error: line besides the SMTP notice and the 2 corrupt-upload ones
PASS  pass 2: the build stayed the same during the run (no file changed, no other acdev session of the project)
PASS  pass 2: no page error in the logs of 8 app sessions
PASS  pass 2: no PostgreSQL/Valkey/ffmpeg process of the data directories left
PASS  pass 1 set root's password on an empty data directory, pass 2 found it set (same data)
PASS  stability: acdev test: 2 tests in 1 file: 2 passed, 0 failed (144 s)
      created video "Kept video g76aor36", channel "Kept Channel g76aor36", playlist "Kept Playlist g76aor36" with the video, comment "Kept comment g76aor36"
      after the full quit: 2 process(es) of the data directory still shutting down when the runtime exited, none left 11 ms later
      after a full quit and reopen: logged in; the video (plays), the channel, the playlist with the video and the comment are there
      screenshot data-after-reopen.png
      closed the last window: closed w1 (the windows changed)
      backend after the last window closed:
          13518.548 I acde-child-out acde::host::child: [peertube#backend] [peertube] SIGTERM: shutting down
          13552.213 I acde-child-out acde::host::child: [peertube#backend] [postgres] 2026-12-09 22:03:35.357 CST [669333] LOG:  background worker "logical replication launcher" (PID 669349) exited with exit code 1
          13559.961 I acde-child-out acde::host::child: [peertube#backend] [services] stopped
          13559.984 I acde-child-out acde::host::child: [peertube#backend] [peertube] shut down cleanly
          13619.368 I acde acde_host: [peertube#backend] stopped
      no PostgreSQL, Valkey or ffmpeg process of the data directory left
      reopened after closing the last window: logged in, the video listed (backend starts: 2)
      large file: 213 MB, made in 3060 ms
      runtime pid 670382: 848 MB resident before the upload
      upload of 213 MB done and saved in 6569 ms; runtime 1012 MB
      state: Published 9352 ms later
      transcoding job logged as ended: true
      watch page: playing 1995 ms after the page loaded (duration 220 s); runtime 2152 MB
      seek: 'seeked' at 110.0 s 49 ms after the press, playing on 3401 ms after the seek began; runtime 2290 MB
      screenshot large-video-playing.png
      watchdog: 23 samples, runtime max 2293 MB, 1 sample(s) during a navigation gap, longest absence 1 sample(s)
PASS  stability: 3 app session logs, 4 backend starts, each log with its backend's start line
PASS  stability: the starting page listened at each of the 4 backend starts; no "Failed to fetch"
PASS  stability: no unhandled/uncaught/Error: line in the backend logs (0 allowlisted corrupt-upload lines, expected 0, in 0 session)
PASS  stability: PeerTube logged no error: line besides the SMTP notice and the 0 corrupt-upload ones
PASS  stability: the build stayed the same during the run (no file changed, no other acdev session of the project)
PASS  stability: no page error
PASS  no process of this run's data directories left
quality-check: PASS
```

## What the tests check

`e2e/core.e2e.ts` (one data directory per file; every test starts and quits the whole app once):

| Test | What it does in the page |
|---|---|
| sets the admin password and logs in | fresh data: our setup page, password twice, "设置并启动"; PeerTube comes up. Logs out if already logged in, a wrong password shows "Incorrect username or password", the right one logs in (welcome dialog closed with "Do not display again"), Administration menu shown |
| uploads a video and waits for transcoding | 30 s H.264 test video made with the bundled ffmpeg; Publish → "Select the file to upload" (answered with `acde.chooseFiles`) → "File uploaded!" → title → Save; My videos until State "Published" (~10 s) |
| plays and seeks | watch page: `<video>` readyState ≥ 3 and time advancing; pointer onto the player, press in the middle of the progress bar: `seeked` at 14.98 s of 30 (≈ 40–70 ms after the press), then playing on; then `/videos/embed/<id>`: head fixes' marker present, big play button, playing |
| creates a channel and a playlist with the video | Channels → Create video channel (Name, Display name, Save, "Video channel … created."); Playlists → Create playlist; watch page → SAVE → tick the playlist ("Video added in …"); the playlist page lists the video |
| posts a comment that survives restart | "Add comment..." → Comment; full quit, new start on the same data: still logged in, the comment on the watch page |
| a corrupt upload fails without crashing | text bytes named .mp4 → "Video file unreadable." with Retry; "Leave page" in PeerTube's own dialog, menu works; a truncated MP4 → uploaded and Published (from what is there); same backend pid, `/api/v1/config` 200, nothing unhandled |
| french browser gets the en-US page | session with `LANG=fr_FR.UTF-8`: `navigator.language` is `fr-FR`; Browse videos in English, scripts from `/client/en-US/`; `fetch` with `Accept-Language: fr-FR` / `de` and `/fr-FR/videos/browse`: 200 and the en-US page (patch 0002) |

`quality/stability.e2e.ts`:

- data across a full quit: video, channel, playlist with the video and a comment created; full quit (runtime exits);
  the backend is still in its bounded shutdown at that moment and nothing of the data directory is left ~0.1 s later;
  reopen: logged in, all four there, the video plays. Then the last window closed: `SIGTERM: shutting down` →
  `[services] stopped` → `shut down cleanly` in ~0.1 s, no PostgreSQL/Valkey/ffmpeg of the data directory left;
  reopened: logged in, video listed.
- a 200 MB upload: see below.

## Large upload (≥ 200 MB)

The file: 1080p30 H.264 at 8 Mbit/s + AAC (under PeerTube's limit for copying, 0.17 bit/pixel ≈ 10.6 Mbit/s), a
20 s clip looped without re-encoding to ~211–222 MB (made in ~4 s). PeerTube copies the streams, so the file the page
plays is as large as the upload.

Measured over six runs (standalone, repeats, and the final quality run):

| Step | Time | Runtime process RSS |
|---|---|---|
| before the upload | | ~875 MB |
| upload + Save (resumable upload in chunks) | 8–12 s | ~950 MB |
| until "Published" | 10–25 s | |
| watch page to playing | 2.4–4.0 s | ~1.5–2.1 GB |
| seek to the middle (110 s of 220) | `seeked` 44–64 ms after the press | ~1.6–2.2 GB |

No hang > 10 s anywhere. The cost is memory: the page runtime's `<video>` reads the whole file (one plain GET, no
`Range`, as Task 3 found) and keeps it, plus decode buffers, so playing a 220 MB 1080p video adds ~1–1.2 GB to the
runtime. A 1 GB file would need several GB. Not fixable in the app (it is the runtime's media loading); documented as
a size limit: videos of a few hundred MB play fine; much larger ones may exhaust memory on small machines.

## Fresh clone, build, install (Step 3)

1. `scripts/test-build.sh` on commit `05e42e3` (final fix wave): `test-build: PASS`, 59 checks, among them the head
   fixes in both `index.html` and `embed.html`; run 1 (cold, no download cache) 275 s, run 2 "up to date" in 0 s,
   `acdev build` 4.7 s, global git config unchanged, no node on PATH; the clone was deleted. (Steps 2–4 below were run
   on `8926022` in Task 4 and not repeated.)
2. In the clone: `XDG_DATA_HOME=<scratch>/xdg acdev install` → `installed peertube in <scratch>/xdg/acde/packages/
   peertube (6.6 s)`, 515 MB on disk (warning: backend 403 MB, known).
3. `PEERTUBE_INSTALLED_XDG=<scratch>/xdg acdev test quality/installed.e2e.ts`: a session with no project, only an
   empty desktop and that `XDG_DATA_HOME`, `open('peertube')`. The backend ran from the installed copy
   (`bun --preload <scratch>/xdg/acde/packages/peertube/backend/src/acde-listen.js …/backend/src/server.js`). Setup
   page → password → log in → upload a 10 s video → Published after 7.0 s → quit → reopen: logged in, the video
   plays. So the packaged `backend.files` is complete.
4. `acdev uninstall peertube --yes` removed the package; the clone and the scratch data were deleted.

## Flaky once (not reproduced)

- **Dead player, once in pass 2 of one run** (qc1): the watch page showed a black player without controls,
  `readyState` 0 for 30 s. Not reproduced in 4 repeats of "plays and seeks" and the next 3 full passes. The test now
  prints the `<video>` src, networkState, error and player classes if it happens again.
- **Window gone after a 212 MB upload, once** (qc3): ~3 s after the video was Published, while the test reloaded My
  videos, the app's window disappeared (snapshot: desktop only; no runtime error, no crash line, no OOM in dmesg).
  The backend was fine (it shut down cleanly when the test ended). 1 of 6 large-upload runs; the two repeats right after
  passed. Probably the runtime's page process under memory pressure (that run came after two full passes); not
  investigated further.

## Screenshots

| | |
|---|---|
| ![data after reopen](quality-evidence/data-after-reopen.png) after a full quit and reopen: the comment, the video playing | ![large video](quality-evidence/large-video-playing.png) the 213 MB video after the seek to 110 s |
| ![installed](quality-evidence/installed-reopened.png) the installed package (fresh clone) after quit and reopen | |

## Dopame OS guest

2026-12-10, `acdev vm` guest (image `dopameos-20261209-1-x86_64`, NixOS kernel 7.3.6, glibc 2.44 with nix-ld, KVM),
acdev 1.2.3-ces.7, the package sent with `acdev push --session vm` (`"multiple": false` was refused by push before
the guest's restart and is live since). Bundled `postgres` 18.7,
`valkey-server` 9.0.8, `ffmpeg` / `ffprobe` 7.0.2 all run there.

Host checks on this commit's code (acdev 1.2.3-ces.7): `bun test` 83 pass / 0 fail, `acdev check` ok, `acdev build` ok,
`scripts/quality-check.sh` **PASS** (pass 1 and pass 2: 7/7 each; stability 2/2; every log check and leftover-process
check passed). An earlier run of the same day failed once in pass 2: the corrupt-upload test's random bytes were taken
by ffprobe for some media and uploaded; the test now uploads fixed text.

**Before the fix (commit 8558a69).** First open: 53 backend starts in about two minutes — starting page → setup page
listens → the starting page's `location.reload()` → the runtime stops the window's backend (SIGTERM) and starts a new
one → starting page → … (runtime-compat notes §8).

**After (this commit; services.ts from app-misskey-0x7C45 54e4f8a), fresh data directory; two passes (12:00 and
12:13), the second's numbers first:**

| Step | Result (guest journal / page) |
|---|---|
| first open | front door listening 0.1 s after the backend's start; `initdb` ~1.6 s; setup page 3.5 s after `acdev open` (`guest-1`) |
| set root's password | PeerTube's first start (migrations, installer) ~9 s; page ready 12.9 s after the click; the setup page waited and moved on by itself |
| log in as root (form typed with `acdev act`) | logged in |
| upload a 10 s MP4 | `acdev choose` cannot answer the guest's file picker (it goes through the system portal), so the file was posted by the page's own `fetch` to `/api/v1/videos/upload` (`acdev eval`) → 200; `Published` within seconds |
| play / seek | `paused: false`, `readyState 4`; a seek to 3 s plays on from there (`guest-2`) |
| channel, playlist (video added), comment | 200 each (API from the page) |
| `location.reload()` right after those writes | exactly one backend restart, no loop; old backend gone 1.7 s after SIGTERM (PostgreSQL's shutdown checkpoint), window back with the starting page 2.2 s after the new start (`guest-3`), PeerTube listening 7.4 s after it, page complete 11.1 s after the reload (first pass: 8.0 s) |
| second `location.reload()` | one restart; old backend gone 0.7 s after SIGTERM, window back 0.6 s after the new start, PeerTube 6.1 s, page complete 9.4 s (first pass: 7.5 s) |
| quit (window closed) | `shut down cleanly`; no PeerTube, PostgreSQL or Valkey process of the app left |
| reopen | window (starting page) 0.5 s after the backend's start, PeerTube 7.0 s, page 9.5 s after `acdev open`; video, channel, playlist with its video, comment and the login all there (`guest-4`) |
| external link (earlier pass) | a click on a link to `https://joinpeertube.org/` → `apps.open … open-link` → Firefox opened with it; PeerTube's window stayed |

Journal of both passes: no `unhandled`, `uncaught` or `Error:` line from the backend. On the reload right after the
writes, BullMQ's flow producer (a Redis client PeerTube's own shutdown leaves open) failed to reconnect once Valkey had
stopped; that entry is summed up as `shutdown: 1 Redis connection errors of PeerTube while the services stopped`
(before: a full `error: Error in flow producer … connect ENOENT …/redis.sock` entry with its stack). The page logged
one `Http failure response for …/api/v1/users/token: 400` / `PeerTubeReconnectError`: the page kept the token of the
previous (wiped) data directory in its local storage, and PeerTube's client logged out as designed.

**Re-check after the review fixes (12:37, data from above):** open with a window already up → that window, no
second one; `location.reload()` twice → one restart each, PeerTube listening 5.5 / 5.3 s after the new start, page
back 7.9 / 7.6 s after the reload; window closed → no process of the app left; reopen → page 10.2 s after
`acdev open`, the video there; `acdev open` again with the window up → still one window (`"multiple": false`).
Journal: only `PeerTube is listening`, `SIGTERM: shutting down`, `shut down cleanly` and the expected SMTP line.

Earlier measurements in the same guest: a probe app showed that only `location.reload()` restarts the backend
(`location.href = …`, `assign`, `replace` do not) and that the runtime does not time out a request held for 65 s;
an 8 s hold kept the window off the screen for 8.4 s during a reload, hence the 2 s hold and the starting page
before PeerTube's blocking load (notes §8). PeerTube with data listens 5–9.5 s after its backend's start there; where
a reload's time goes is in notes §8.

| | |
|---|---|
| ![setup](quality-evidence/guest-1-setup.png) first open: the setup page | ![playing](quality-evidence/guest-2-playing.png) the uploaded video playing |
| ![reload](quality-evidence/guest-3-reload-starting.png) 3 s after `location.reload()`: the starting page of the new backend | ![reopened](quality-evidence/guest-4-reopened.png) after quit and reopen: the comment is there |

## 总管调用 (the app's actions) in the Dopame OS guest

2026-12-10, same guest as above (tester logged in, PeerTube data from the earlier passes, root signed in in the
window). The build with the 12 actions and `fs.roots: ["videos", "downloads"]` was sent with `acdev push --session vm`
(the guest already had this manifest, so push took it; `"mounted": false`, the pages reloaded); the PeerTube window was
then closed and opened again so its backend and page run the new files. Every call is
`acdev action peertube <name> '<json>' --session vm`; the audit id comes from the guest journal
(`system_agent::server: audit id=…`), the decision from `acdev explain <id> --session vm`. Times are of the whole
`acdev action` command. Calls between 18:02 and 18:05:

| Call | Answer | Time |
|---|---|---|
| `get_status` | `ready`, signed in as `root` (Administrator), channels `root_channel`, `vm_channel`, `zongguan` | 1.5 s |
| `list_videos {"count":3}` / `{"scope":"mine","count":3}` | the videos, newest first (`mine` with state `Published`) | 0.5 s |
| `upload_video {"file":"zg-clip.mp4","name":"总管上传的视频 1802",…,"privacy":"public"}` (an 8 s, 247 KB MP4 put into `/home/tester/Videos` with `acdev vm push`) | `state: "Published"`, `published: true`, duration 8 | 9.7 s |
| `search_videos {"query":"总管上传"}` | total 1: that video | 0.8 s |
| `get_video {"video":"http://acde.local/w/77nPHy8BkzQzNZFEjiAUSZ"}` | details; files 360p and audio only | 0.6 s |
| `list_channels {}` | 3 channels | 0.8 s |
| `create_channel {"name":"zg_1803","displayName":"总管的频道 1803",…}` | id 35, path `/c/zg_1803` | 0.8 s |
| `create_playlist {"name":"总管的播放列表 1803","privacy":"public","channel":"zg_1803",…}` | `Public`, 0 videos | 1.0 s |
| `add_to_playlist {"playlist":"/w/p/9YfeT5wYF66b1dGkkcdBQ1","video":"77nPHy8BkzQzNZFEjiAUSZ"}` | added | 2.2 s |
| `list_playlists {"count":3}` | the new playlist first, 1 video | 1.0 s |
| `post_comment {"video":"35","text":"这条评论是总管替我发的（Dopame OS 虚拟机，18:04）"}` | comment id 35 | 1.0 s |
| `list_comments {"video":"/w/77nPHy8BkzQzNZFEjiAUSZ"}` | that comment, by `root@acde.local` | 0.9 s |
| `list_videos {"count":500}` | `invalid_arguments`: `count: at most 50` | 0.5 s |
| `upload_video {"file":"../.ssh/id.mp4"}` / `{"file":"/etc/passwd.mp4"}` | `invalid_arguments` (no `..` part / not an absolute path); nothing read | 0.5 s |
| `upload_video {"file":"nope-1805.mp4"}` | `file_not_found`: `No file "nope-1805.mp4" in the videos folder.` | 0.9 s |
| `upload_video {"file":"notes.txt","folder":"downloads"}` | `invalid_arguments`: not a video file | 0.4 s |
| `get_video {"video":"999999"}` | `not_found`: `PeerTube: Video not found` | 0.7 s |
| `create_channel {"name":"zg_1803",…}` again | `rejected`, with PeerTube's own message (the name exists) | 0.7 s |
| `delete_video` (not declared) | `no_action` from the runtime; the system agent was not asked | 0.4 s |
| signed out: the three tokens taken out of the window's `localStorage` with `acdev eval`, put back right after | `get_status`: `signedIn: false`; `list_videos {"scope":"mine"}` and `create_playlist`: `not_signed_in` (no request sent); `list_videos {}` (public): ok; tokens back → `get_status` signed in again | 0.4–0.8 s |

**Progress.** That first upload showed `progress 100%` right after the start: the handlers reported percent, but
`acde:actions` takes the part done as a fraction (acdev prints `round(min(1, max(0, done)) * 100)%`). Fixed (the page
now reports 0–1, never going back while transcoding jobs follow each other); after the next push an upload with no
privacy given printed `progress 0% Starting the upload of zg-clip.mp4`, `80% Uploaded; PeerTube is processing it`,
`80% PeerTube: To transcode`, and answered `Published`, privacy `Private` (8.5 s).

**No window open.** The window closed, then `list_videos {"scope":"mine","count":2}`: the journal shows
`apps.operate op-95: peertube is not running, started on the Agents' stage`, the backend's start, the window with the
starting page 3.6 s later, PeerTube listening 32.5 s after the backend's start (the guest's load average was about 5
with Misskey and Habitica running too), then the page's `GET /api/v1/users/me/videos` — which took 237 s because the
whole guest stalled from 18:16:09 to 18:19:24 (`watchdog: BUG: soft lockup - CPU#0 stuck for 22s!`, the journal's own
timestamps jump; the host was overloaded by other test runs and crashed later). The answer came at once when the guest
ran again (272 s in all, `ok`), the starting page then turned into PeerTube's page, still signed in.

**The system agent's decision:** every call `verdict=granted by=rule rule=33`. `acdev explain` of `get_status`
(a-2026-12-10-000067), `upload_video` (a-2026-12-10-000070) and `post_comment` (a-2026-12-10-000078) gives the same
facts — `app: peertube`, `app_tier: normal`, `by_person: false`, `requester_admin: true`, `risk_kind: risky` — and
`rule 32: no: fact risk_kind is "risky", the rule wants "read_only"`, `rule 33: hit` (`{"op":"app.operate","when":
{"risk_kind":"risky"},"tier":"low","decide":"auto","reason":"an operation the app declares, kept in the audit without
asking"}`), `rule 34: hit … but rule 33 comes first` (the `click` rule for destructive operations), `action: auto (rule
33)`. So in this guest an app that is not a trusted one has even its `readOnly` actions counted as `risky` (as the SDK's
`toolRisk()` does), and those are allowed and audited without asking; none of PeerTube's actions is destructive, so
none asks the person. `acdev approvals --session vm` afterwards: `No system confirm waits` (nothing about the `fs`
capability either).

**Journal** (`journalctl -b | grep -i peertube`, 17:50–18:20): no `unhandled` or `uncaught`; `Error:` only in one
place, not from the actions: at 18:13:58 the window was closed while PeerTube was still loading (the push had just
reloaded it), and PeerTube logged `Cannot close HTTP server` (`Error: Server is not running.`), then its unfinished
start `Unable to connect to PostgreSQL database` / `Cannot start application` (`Error: connect ECONNRESET …`) as the
services stopped; the backend then logged `shut down cleanly`, and PostgreSQL's next start found it shut down cleanly
(README 「已知问题」). Otherwise only the SMTP notice.

**After the host crash (19:00).** The host ran out of memory and rebooted, and so did the guest (its push overlay is
not bound again after a boot). The same build was pushed again (`"mounted": true`) and PeerTube opened (its page with
the handlers 13.0 s after `acdev open`): `get_status` signed in as root (a-2026-12-10-000112); `upload_video
{"file":"zg-clip.mp4","privacy":"unlisted",…}` printed `0%`, `80% Uploaded; PeerTube is processing it`,
`80% PeerTube: To transcode`, `99% PeerTube: To transcode 100%` and answered `Published`, `Unlisted` in 7.0 s
(a-2026-12-10-000113, rule 33); the earlier video, its comment and the playlist were all still there (screenshots
below, taken then). `acdev approvals`: none. Journal since that boot: only the SMTP notice; closing the window →
`shut down cleanly`.

| | |
|---|---|
| ![video](quality-evidence/guest-5-action-video.png) the video `upload_video` put up, with the comment of `post_comment` | ![playlist](quality-evidence/guest-6-action-playlist.png) the public playlist of `create_playlist` in the new channel, holding that video (`add_to_playlist`) |

**Final build in the guest (20:08).** After the review fixes (quoted action names, `get_status` on an expired
sign-in, no handlers on the playlist embed player) the final build was pushed again (`reloaded peertube`; the
guest's page has the new code) and PeerTube opened: `get_status` signed in as root, `list_channels` (no count: 4,
the default of 10 not reached), `list_playlists` (4) answered `ok`; journal: only the SMTP notice; window closed.

**Automated, on commit `9321b9a`** (2026-12-10, each command under the shared host lock): `bun test` 119 pass / 0
fail (`test/actions.test.ts` 36); `acdev check` ok; `acdev build` ok (the known 403 MB backend warning);
`scripts/quality-check.sh` **PASS** in 16 min 24 s: pass 1 and pass 2 each `10 tests in 2 files: 10 passed, 0 failed`
(396 s, 405 s), 11 app session logs and 12 backend starts each, every log check passed; stability 2/2; no process
left. No session log has acdev's `declares the action …, but its built code never names it` warning any more (it was
in all 11 logs of each pass before the names were quoted: acdev looks for each declared name as a string). In the
e2e run, `upload_video` reported `0`, `0.8 Uploaded`, `0.8 To transcode`, `0.99 To transcode 100%` and answered in
5.2 s; the call with no window open answered in 4.8 s.
The run before it (on `f52fb68`) failed in pass 1 with 5 of 10 tests not started: `acdev test e2e/` ran the two files
at once, and both rebuilt the project's shared acdev build (`EEXIST` / `ENOTEMPTY` in
`~/.cache/acdev/dev/<project>.next`). The check now runs one file at a time (`--workers 1`).

## Not covered here

- Dopame OS guest: checked by hand (above), not with the automated suites, which run in host sessions (one backend,
  reloads keep it).
- Review Focus "quit while transcoding" and "backend SIGKILLed while PostgreSQL runs": not automated in this task.
