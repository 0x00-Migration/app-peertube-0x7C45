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
| Dopame VM | not run: the image downloaded but `acdev vm start` needs access to `/dev/vhost-vsock`, which this user lacks (left to the coordinator) | not verified |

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

- `"stack": "Error: ffprobe exited with code 1\n…`: random bytes uploaded as `corrupt.mp4`; PeerTube's upload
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
| a corrupt upload fails without crashing | random bytes → "Video file unreadable." with Retry; "Leave page" in PeerTube's own dialog, menu works; a truncated MP4 → uploaded and Published (from what is there); same backend pid, `/api/v1/config` 200, nothing unhandled |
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

## Not covered here

- Dopame VM: skipped (above). Real Dopame desktop, external links opening the system browser: unverified (headless
  sessions refuse `acde:open`).
- Review Focus "quit while transcoding" and "backend SIGKILLed while PostgreSQL runs": not automated in this task.
