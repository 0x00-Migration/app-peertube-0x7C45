# PeerTube → Dopame OS Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** PeerTube v8.3.2 runs as a Dopame OS app that meets the contest's 「优秀」 bar: the five core features work, it installs in one go, data survives quitting, it runs stably over two passes, and the README is honest.

**Architecture:** Same pattern as Habitica (reference repo `../app-habitica-0x7C45`) and the sibling Misskey migration (`../app-misskey-0x7C45`, whose `src/backend/services.ts` — bundled PostgreSQL + Valkey on AF_UNIX sockets — is copied here and extended). The root `postinstall` fetches the pinned `upstream/` submodule, applies server patches, installs with Bun from a committed Bun lockfile, builds the server with `tsc` under `bun --bun`, downloads the official v8.3.2 release tarball (sha256-pinned) only for its prebuilt Angular client (trimmed to en-US + zh-Hans-CN, no source maps), and builds Valkey. ffmpeg/ffprobe come from npm static packages. A thin Bun backend starts PostgreSQL 18 + Valkey, writes `production.yaml` into `$ACDE_APP_DATA`, sets `NODE_CONFIG_DIR`, and dynamically imports `upstream/dist/server.js`.

**Tech Stack:** Bun 1.4.5, acdev 1.2.3, PeerTube v8.3.2 (Express, Sequelize, BullMQ, socket.io, fluent-ffmpeg; Angular client prebuilt), `@embedded-postgres/linux-x64@18.7.0-beta.19`, Valkey 9.0.8, `ffmpeg-static@5.3.0` + `@derhuerst/ffprobe-static@5.3.0` (ffmpeg 7.0.2).

**Spec:** the contest card (PeerTube, A tier) and the spike findings (in place of a design doc, at the user's request):
- `docs/superpowers/notes/2026-12-09-spike.md` — PeerTube on Bun: install/build/run, release tarball, config, outgoing URLs, locale 500.
- `docs/superpowers/notes/2026-12-09-bundled-services-spike.md` — PostgreSQL/Valkey/ffmpeg.
- Card core features: (1) 管理员登录 (2) 上传视频并等转码完成 (3) 播放并拖动进度 (4) 建频道和播放列表 (5) 发评论. Card note: no MediaSource → transcode to web videos (direct MP4), not HLS. Federation out of scope.
- 「优秀」: core features + 一次装好 + 数据不丢 + 跑得稳 (two passes; no crash, white screen, ~10 s hang, error popup, unhandled backend error) + README 说实话.

## Global Constraints

- Never commit changes inside `upstream/`; every upstream change is `patches/NNNN-<name>.patch`, one change per patch. The prebuilt client is not patched: client-side fixes go through `instance.customizations.javascript`/`.css` written by our config, kept in `src/client-fixes/*.js|css` and documented like patches.
- Graders build `main` exactly as CI: fresh clone without submodules, `bun install --frozen-lockfile`, `acdev build`. Bun + git (+ gcc/make for Valkey) only; downloads (release tarball, Valkey source) sha256-verified with retries.
- Runtime writes only under `$ACDE_APP_DATA`; every `storage.*` path absolute under it; `TMPDIR` in it. Install dir read-only.
- PostgreSQL and Valkey on AF_UNIX sockets in `$ACDE_APP_SOCKETS` only; PostgreSQL stopped with SIGINT; total shutdown < 2.7 s.
- `webserver: { https: false, hostname: acde.local, port: 80 }`; transcoding: web videos on, HLS off (and not re-enableable from the admin UI, or re-enabling is harmless — decide and document); tracker/P2P off; geo_ip, check_latest_version, plugins index, remote search, imports, auto-follow off.
- Admin: first start shows our setup page in the app to set the `root` password (upstream only logs a random one), stored by PeerTube (no plaintext copy kept).
- Page runtime constraints as in Habitica's `docs/superpowers/notes/2026-12-04-runtime-compat.md` (no Service Worker/WebRTC/MediaSource, `confirm()` false, `display: contents` ignored, cross-origin keep-alive hang).
- Every commit: `bun test`, `acdev check`, `acdev build` pass. Upstream deps stay out of the root `package.json` (acdev check flags `bcrypt`). Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

- Upload a non-H.264 or audio-only file, or a corrupt one → job fails visibly in the UI, server keeps running, no unhandled rejection.
- Quit while transcoding → next start resumes or marks the job failed; no orphan ffmpeg processes; video not stuck forever "transcoding" without explanation.
- Browser `Accept-Language` not en/zh (e.g. fr) → page renders in en-US, never 500.
- Large upload (≥ 200 MB) → upload completes (no body-size or temp-dir limits inside the install dir).
- Backend SIGKILLed while PostgreSQL runs → clean next start, data intact.

---

### Task 1: Build pipeline

**Files:**
- Create: `scripts/build-upstream.sh`, `scripts/upstream-commit`, `scripts/client-release.sh` (download `https://github.com/Chocobozzz/PeerTube/releases/download/v8.3.2/peertube-v8.3.2.tar.xz`, pinned sha256, retries, extract only `client/dist` for en-US + zh-Hans-CN + shared assets + standalone + locale jsons, no `.map`), `scripts/valkey.sh` (copy from the Misskey repo), `scripts/test-build.sh`, `patches/0001-bun-lockfile.patch` (Bun-migrated lock, video.js patch entry dropped per spike), `patches/0002-shipped-locales-fallback.patch` (page-html: unknown/unshipped locale → en-US)
- Modify: `package.json` (postinstall; deps `@embedded-postgres/linux-x64@18.7.0-beta.19`, `ffmpeg-static@5.3.0`, `@derhuerst/ffprobe-static@5.3.0`; `trustedDependencies`), `.gitignore`, `.github/workflows/check.yml`

**Interfaces:**
- Produces: `upstream/dist/server.js` + server dist, trimmed `upstream/client/dist`, pruned production node_modules (drop typescript platform pkg, musl/wasm sharp, P2P/webtorrent/node-datachannel if not imported at startup — verify), `vendor/valkey/bin/valkey-server`, ffmpeg/ffprobe binaries at known paths.

- [ ] **Step 1:** Port the Misskey/Habitica `build-upstream.sh`; server build = `bun --bun node_modules/.bin/tsc -b server/tsconfig.json && bun --bun node_modules/.bin/tsc-alias --project server/tsconfig.json` + the `cp` lines of upstream `scripts/build/server.sh`; run with `PATH` stripped of `node` to prove Node-free.
- [ ] **Step 2:** Patches 0001, 0002 with checks.
- [ ] **Step 3:** `client-release.sh` with sha256 (compute once and pin), idempotent.
- [ ] **Step 4:** Prune; measure sizes; native addon scan.
- [ ] **Step 5:** `test-build.sh` fresh clone (assert server dist, client en-US + zh-Hans-CN index.html, valkey/postgres/ffmpeg/ffprobe `--version`, second install no-op, `acdev build`). Run once; record timing.
- [ ] **Step 6:** Commit.

### Task 2: Bundled services + config + thin backend

**Files:**
- Create: `src/backend/{paths,services,config,shutdown,fatal,setup-page}.ts`, `src/server.ts`, `src/setup/index.html`, `test/*.test.ts`
- Modify: `acde.config.jsonc` (`entry: "/"`, `multiple: true`, size, icon, `backend` with `lifetime: "app"` and `files`), delete placeholder `index.html`, `src/main.js`, `src/i18n.js`, `src/locales/`

**Interfaces:**
- Consumes: Misskey's `startServices(...)` (copy; adapt `initdb -U peertube`, db `peertube_prod`, `CREATE EXTENSION pg_trgm, unaccent`).
- Produces: `writeProductionYaml(o: { dataDir: string; pgSocketDir: string; redisSocket: string; ffmpeg: string; ffprobe: string }): string`; setup state `adminPasswordSet` in `$ACDE_APP_DATA/state.json`.

- [ ] **Step 1: Tests:** yaml has webserver acde.local:80 http, db host socket dir, redis socket, all storage paths under dataDir, HLS off/web videos on, tracker/geo_ip/version-check/plugins-index/imports off, `customizations.javascript` contains the client fixes file; services tests as in Misskey (port them).
- [ ] **Step 2:** `server.ts`: dirs → services → yaml → env (`NODE_CONFIG_DIR=<upstream>/config:<dataDir>/config`, `NODE_ENV=production`, `FFMPEG_PATH`/`FFPROBE_PATH` or config, `TMPDIR`) → if no admin password yet: serve the setup page (set root password, min length per PeerTube rules) and, on submit, set it — via `PT_INITIAL_ROOT_PASSWORD` env on first boot if upstream supports it (check `server/core/initializers/installer.ts`), else a one-change patch — then switch in-process to PeerTube (Habitica pattern) → dynamic import of `upstream/dist/server.js`. Shutdown: drain, close, `services.stop()`, kill ffmpeg children, exit 0 < 2.7 s.
- [ ] **Step 3:** `backend.files` with sizes recorded in `docs/superpowers/notes/2026-12-09-package.md`.
- [ ] **Step 4: Verify in `acdev dev --headless`:** setup page → set password → PeerTube home renders, console errors empty, backend log clean, `acdev stop` clean with no orphan processes, restart reuses data and skips setup.
- [ ] **Step 5:** `acdev check`, `acdev build`; commit.

### Task 3: Core features in the page runtime

**Files:**
- Create: `src/client-fixes/*`, `patches/0003-…` onward as found, `docs/superpowers/notes/2026-12-09-runtime-compat.md`

- [ ] **Step 1:** Drive in `acdev dev --headless`: log in as root; upload a local MP4 (generate a 10 s 720p H.264 test file with the bundled ffmpeg, keep it outside the repo or under `e2e/fixtures/` if ≤ 1 MB) and wait for "published"; play and seek to the middle (check `video.currentTime` moves after seek and `readyState` ≥ 3); create a channel and a playlist and add the video; post a comment, reload, still there.
- [ ] **Step 2:** For each failure: root cause, fix via server patch or `src/client-fixes` (external links → system browser via `acde:open` + `openFiles` capability; any `display: contents`/modal/Enter quirks; player fallbacks). Record each in the compat notes.
- [ ] **Step 3:** `bun test`, `acdev check`, `acdev build`; commit.

### Task 4: End-to-end tests and 「优秀」 checks

**Files:**
- Create: `e2e/helpers.ts`, `e2e/core.e2e.ts`, `quality/stability.e2e.ts`, `scripts/quality-check.sh`, `docs/superpowers/notes/quality-evidence.md`

- [ ] **Step 1: e2e** (roles/names): `sets the admin password and logs in`, `uploads a video and waits for transcoding`, `plays and seeks`, `creates a channel and a playlist with the video`, `posts a comment that survives restart`; plus Review Focus checks: `a corrupt upload fails without crashing`, `french browser gets the en-US page`.
- [ ] **Step 2:** `quality-check.sh` (port): two passes on one data dir, clean logs, clean last-window close, no orphan postgres/valkey/ffmpeg, reopen works.
- [ ] **Step 3:** Fresh-clone build installed with `acdev install` (separate `XDG_DATA_HOME`), smoke, uninstall; Dopame VM check via `acdev vm` if available.
- [ ] **Step 4:** Evidence doc; commit.

### Task 5: README, CI, ship

- [ ] **Step 1:** README per contest template (as Habitica/Misskey): every patch and client fix, services (PostgreSQL 18, Valkey 9.0.8, ffmpeg 7.0.2 static, AF_UNIX), prebuilt client from the official release and why, core-feature checks matching e2e names, known issues (no federation, no HLS/P2P/live, no imports, no email, two UI languages, anything found), AI tools.
- [ ] **Step 2:** Push the feature branch; CI green.
- [ ] **Step 3:** Commit.
