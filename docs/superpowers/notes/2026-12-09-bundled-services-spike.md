# Spike: bundled PostgreSQL / Redis / ffmpeg for Dopame apps (Misskey, PeerTube)

Date: 2026-12-08/09. Host: Kali x86_64, Bun 1.4.5, acdev 1.2.3. Scratch: `.spike/services/` (scripts in `.spike/services/scripts/`).
Everything below was run as uid 1000 (non-root) from directories made read-only with `chmod -R a-w`, data in a separate writable dir, sockets in a separate dir (a stand-in for `$ACDE_APP_SOCKETS`).

## TL;DR

| Component | Recommended source | Version | Size shipped | System deps | Proven |
|---|---|---|---|---|---|
| PostgreSQL | npm `@embedded-postgres/linux-x64@18.7.0-beta.19` (17.x: `17.12.0-beta.19`) + `trustedDependencies` | 18.7 | 60 MB (`native/`), trimmable to ~58 MB | glibc >= 2.27 only (ICU 60, OpenSSL 1.1, libxml2, zlib, lzma are bundled with `$ORIGIN/../lib` RUNPATH) | initdb + postgres from a RO dir, Unix socket only, `pg` client from Bun, `CREATE EXTENSION pg_trgm/unaccent` |
| Redis | **Valkey 9.0.8 built from a pinned source tarball** in the root `postinstall` (`make BUILD_TLS=no USE_SYSTEMD=no`, ~70 s) | Valkey 9.0.8 (reports `redis_version:7.2.4`) | 5.8 MB stripped (server 4.4 MB + cli 1.6 MB) | libc + libm only | RO dir, `--port 0 --unixsocket`, `EVAL`, EVALSHA, streams, AOF; **BullMQ 5.81.6 job via ioredis over the socket** |
| ffmpeg/ffprobe | GitHub release `eugeneware/ffmpeg-static` tag `b6.1.1` (= johnvansickle 7.0.2 static), via npm `ffmpeg-static@5.3.0` + `@derhuerst/ffprobe-static@5.3.0` or a pinned download | 7.0.2 | 153 MB (ffmpeg 80 MB + ffprobe 80 MB, uncompressed) | none (statically linked) | from a RO dir: libx264 + aac encode of a test clip, ffprobe reads it back |

Total ≈ 220 MB in `backend/` → `acdev build` prints its "backend/ grows past 100 MB" **warning** (only a warning, per backend.md). Misskey needs PG + Valkey only (~66 MB); PeerTube needs all three (~220 MB).

## Arch (item 4)

`reference/platforms.md`: "Dopame OS itself is Linux … the runtime is built for … Linux on x86_64". `acdev vm` has an aarch64 guest only for Apple-silicon hosts with `--image` (no aarch64 ISO). So **linux-x64 only** is fine; all three choices are x86_64-only as configured. arm64 would need `@embedded-postgres/linux-arm64`, a Valkey arm64 build, `ffmpeg-linux-arm64(.gz)` from the same release — not needed now.

## 1. PostgreSQL

- **Package**: `@embedded-postgres/linux-x64` (zonky-based binaries, published by leinelissen/embedded-postgres). Versions on npm (as of today): 14.25, 15.20, 16.16, 17.12.0-beta.19, 18.7.0-beta.19, 19.0.0-beta.20 (`latest`). "beta" is the JS wrapper's tag; the PG binaries are release builds (`postgres --version` → `PostgreSQL 18.7`).
  - Misskey compose uses PG 18 → 18.7. PeerTube compose PG 17, docs require PG >= 14 → 18.7 also fine, or pin 17.12.0-beta.19 to match exactly. Use the same package for both apps.
  - Only need the platform package, not the `embedded-postgres` wrapper (we spawn `postgres` ourselves).
- **Contents**: `native/bin/{initdb,pg_ctl,postgres}` (no `psql`, no `pg_dump`), `native/lib/*` (libpq, ICU 60 (26 MB of the 46 MB lib dir is `libicudata`), OpenSSL 1.1, libxml2, libxslt, zlib, lzma, ossp-uuid, static `.a` 1.9 MB), `native/lib/postgresql/*.so` (contrib incl. `pg_trgm.so`, `unaccent.so`), `native/share/postgresql` (extension SQL, tsearch data incl. `unaccent.rules`). Built on Ubuntu 18.04 gcc 7.5; needs GLIBC_2.27 max.
- **ldd** (`bin/postgres`): everything non-libc resolves to `bin/../lib/` (RUNPATH `$ORIGIN/../lib`); system only libc/libm/libpthread/librt/libdl. **Gotcha:** the `.so.60`/`.so.5` sonames are symlinks created by the package's `postinstall` (`scripts/hydrate-symlinks.js` reading `native/pg-symlinks.json`). Bun blocks it by default ("Blocked 1 postinstall") → `libicui18n.so.60 => not found`, postgres won't start. Fix: in package.json
  ```json
  "trustedDependencies": ["@embedded-postgres/linux-x64"]
  ```
  then `bun install --frozen-lockfile` creates the 14 symlinks (verified; `ldd` → 0 not found). `backend.files` preserves symlinks, so list `node_modules/@embedded-postgres/linux-x64/native` there. (Fallback if ever needed: commit nothing, create the symlinks in a root `postinstall`.)
- **Proof** (RO copy `cp -a native ro-pg && chmod -R a-w ro-pg`):
  ```sh
  ro-pg/bin/initdb -D $DATA -U postgres --auth=trust -E UTF8 --locale=C.UTF-8
  ro-pg/bin/postgres -D $DATA -k $SOCKDIR -c listen_addresses='' 
  # → LOG: listening on Unix socket "$SOCKDIR/.s.PGSQL.5432"; no TCP
  bun scripts/pgtest.mjs $SOCKDIR      # pg.Client({host: SOCKDIR, user:'postgres'}) → CREATE DATABASE, CREATE EXTENSION pg_trgm, unaccent
  psql -h $SOCKDIR -U postgres -d peertube -Atc "select unaccent('Hôtel Crème'), similarity('peertube','peertub')"  # Hotel Creme|0.7
  ```
  `pg_available_extensions` = 60; installed pg_trgm 1.6, unaccent 1.1. Startup to first query ~200 ms (warm), fast shutdown with **SIGINT** ~55 ms. Fresh data dir ~64 MB after initdb + 2 DBs.
- **Extensions needed**: PeerTube `checkPostgresExtension('pg_trgm' | 'unaccent')` in `server/core/initializers/database.ts` creates them itself if the DB user is superuser (with `-U postgres --auth=trust` it is). Misskey: no `CREATE EXTENSION` anywhere in `packages/backend` (default `fulltextSearch.provider: sqlLike`; pgroonga/meilisearch are optional) → nothing needed.
- **Gotchas**:
  - postgres refuses to run as root (Dopame runs apps as the session user, fine).
  - Use `-c listen_addresses=''` + `-k <ACDE_APP_SOCKETS>`; socket name `.s.PGSQL.5432` (14 bytes with `/`, the exact budget backend.md quotes). Port number is only part of the socket name, no TCP opened.
  - `ACDE_APP_SOCKETS` is recreated per backend start, so it's not in `postgresql.conf`; pass `-k` on the command line each start.
  - Dopame stops the backend with SIGTERM then SIGKILL after 3 s. PG on SIGTERM = *smart* shutdown (waits for clients) → backend must send **SIGINT** (fast) to postgres. On start, check `$DATA/postmaster.pid` for a stale/orphan postmaster (if the backend got SIGKILLed the child may survive) and kill it before starting.
  - Bundled OpenSSL 1.1 is EOL; irrelevant with no TCP/SSL.
  - Locale: use `--locale=C.UTF-8` (or `--locale-provider=builtin` on 17+) so it doesn't depend on system locales.
- **Alternatives considered**: PGlite (accepted by contest, but WASM single-connection; Misskey/PeerTube use TypeORM/Sequelize with pools + LISTEN/NOTIFY-ish patterns via `pg` — would need pglite-socket server; riskier). System packages / docker: not allowed.

## 2. Redis (Valkey)

- **No good npm package**: `redis-memory-server` builds from source in postinstall into a cache dir (meant for tests); `redis-prebuilt` is old & downloads at runtime. No maintained npm package ships a redis-server binary.
- **Option A (recommended): build Valkey 9.0.8 from a pinned tarball in the root package's `postinstall`** (Bun runs the *root* project's lifecycle scripts; only dependency scripts are gated by `trustedDependencies`).
  - URL: `https://codeload.github.com/valkey-io/valkey/tar.gz/refs/tags/9.0.8` (= `github.com/valkey-io/valkey/archive/refs/tags/9.0.8.tar.gz`), sha256 `bd14f6fb0ee8d5c0e7e78073ef9cb24168bddebbe1b0fbf057e1b8d4f342b585` (4.2 MB). Note: a GitHub *archive* tarball sha can in principle change if GitHub regenerates it; alternative pinned source: `https://download.redis.io/releases/redis-8.8.6.tar.gz` sha256 `ac29d4217892d61b8c49345df7ccea92f7f5dde065f94ad86e2d3a5e6f9d3395` (Redis 8 = AGPLv3/RSAL/SSPL tri-license vs Valkey BSD-3).
  - `make -j$(nproc) BUILD_TLS=no USE_SYSTEMD=no` → 70 s on this box, exit 0; `strip` → `valkey-server` 4.4 MB, `valkey-cli` 1.6 MB. Needs gcc/make (present on ubuntu-24.04 runner and here). jemalloc/lua are vendored.
  - ldd: only `libm`, `libc`, ld-linux. **GLIBC requirement = build host's** (2.38 here; ubuntu-24.04 runner → up to 2.39). Dopame OS is Arch-based (pacman) with a rolling glibc, so OK, but it's a risk if the grader's machine has an older glibc (see risks).
  - Check the result into `bin/valkey-server` (git-ignored) and list it in `backend.files`.
- **Option B: official Valkey prebuilt** `https://download.valkey.io/releases/valkey-9.0.8-jammy-x86_64.tar.gz` (38 MB tgz, sha256 `ea5299dac1cf3dd12f5ae53563e1d06b5d2720e4a8ad89dc509c4ff63b732a62`, matches published `.sha256`; also `-noble-`). Unstripped 19.6 MB server. **ldd needs system `libsystemd.so.0`, `libssl.so.3`, `libcrypto.so.3`, `libz`, `libzstd`** (GLIBC_2.34). Works here, but depends on Dopame having those libs → less portable than A. Download host was slow/flaky in this spike (S3, resumable).
- **Option C**: commit the 4.4 MB stripped binary to the repo. Most reproducible, no build in CI; judge whether "binary in git" is acceptable for the contest.
- **Proof** (source build, RO dir):
  ```sh
  ro-valkey/bin/valkey-server --port 0 --unixsocket $SOCKDIR/r.sock --unixsocketperm 700 --dir $DATA --appendonly yes --save ''
  # → "Ready to accept connections unix"; `ss -ltn` shows no TCP listener
  valkey-cli -s $SOCKDIR/r.sock EVAL "return redis.call('ping')" 0   # PONG
  bun scripts/redistest.mjs $SOCKDIR/r.sock   # ioredis {path}: INFO redis_version:7.2.4 valkey_version:9.0.8, EVAL PONG, SET/GET, XADD, SCRIPT LOAD+EVALSHA
  bun scripts/bullmq.mjs $SOCKDIR/r.sock      # BullMQ 5.81.6 Queue+Worker, delayed job → "bullmq job done -> 42"
  valkey-cli -s ... shutdown                  # clean exit, removes socket
  ```
  The prebuilt (option B) passed `redistest.mjs` too.
- **Gotchas**: `--port 0` disables TCP entirely. Socket name `r.sock`/`redis.sock` is well under budget. ioredis/BullMQ accept `{ path }`; Misskey: `redis:` block says "You can specify more ioredis options" → `path:` should pass through (not yet verified in Misskey code). PeerTube: `config/default.yaml` has `redis.socket` (unix socket path). No `redis_version` check found in PeerTube `server/core`. Valkey reports `redis_version:7.2.4` → passes BullMQ's ">= 6.2"/">= 5.0" version checks; PeerTube's Redis 8 recommendation is not a hard requirement as far as grep shows. Use `--appendonly yes` + `--dir $ACDE_APP_DATA/redis` for durability of queues; SIGTERM → valkey saves/exits quickly.

## 3. ffmpeg / ffprobe

- npm options checked:
  - `ffmpeg-static@5.3.0`: `install` script downloads `https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1/ffmpeg-linux-x64(.gz)` at install time. **Bun runs it without `trustedDependencies`** (it's on Bun's default trusted list — observed: the script started downloading with no "blocked" message). Companion `@derhuerst/ffprobe-static@5.3.0` does the same for `ffprobe-linux-x64`. Both pinned via lockfile + release tag (no checksum though; GitHub release assets are immutable-ish).
  - `@ffmpeg-installer/linux-x64@4.1.0` = ffmpeg 4.1 → **too old** (PeerTube needs >= 4.3). `ffprobe-static@3.1.0` = old ffprobe 4.x, 350 MB all-platform package. Not recommended.
- **Binary**: release `b6.1.1` actually contains **johnvansickle `7.0.2-static`** builds (`ffmpeg version 7.0.2-static https://johnvansickle.com/ffmpeg/`), statically linked (`ldd`: not a dynamic executable). ffmpeg 80 MB / ffprobe 80 MB uncompressed (29 MB each as .gz).
  - sha256 `ffmpeg-linux-x64.gz` = `bfe8a8fc511530457b528c48d77b5737527b504a3797a9bc4866aeca69c2dffa`, `ffprobe-linux-x64.gz` = `25d9b6ccb05e3d9de9e04e31e2506d8dd7f9f0418981965ac6df12e8d3afd067`.
  - Encoders present: libx264, libx264rgb, aac, libopus, libvpx, libvpx-vp9.
- **Proof** (RO dir):
  ```sh
  ro-ff/ffmpeg -f lavfi -i testsrc=duration=2:size=320x240:rate=25 -f lavfi -i sine=duration=2 -c:v libx264 -c:a aac -shortest t.mp4
  ro-ff/ffprobe -v error -show_entries stream=codec_name,duration -of csv t.mp4   # h264,2.0 / aac,2.0
  ```
- **Recommended fetch**: either the two npm packages (simplest; `bun install` downloads; files land in `node_modules/ffmpeg-static/ffmpeg` and `node_modules/@derhuerst/ffprobe-static/ffprobe`, list both in `backend.files`), or a root `postinstall` that downloads the two `.gz` from the `b6.1.1` release and verifies the sha256 above (better: checksum-verified, one code path with the Valkey step). Point PeerTube at them via `FFMPEG_PATH`/`FFPROBE_PATH` env (fluent-ffmpeg honors these).
- **Gotchas**:
  - PeerTube docs: "using a ffmpeg static build is not recommended" (issue #6308). Static-glibc builds can't use NSS → **DNS resolution for `http(s)://` inputs inside ffmpeg fails/is flaky**. PeerTube mostly feeds ffmpeg local files (transcoding, thumbnails, HLS); live RTMP ingest is local too. Remote-URL inputs (some import/redundancy paths) should be downloaded by Node first. Test during migration.
  - In this spike `bun install` with these deps was slow when the network was poor (download happens inside `bun install`; the run I time-boxed at 600 s was killed mid-download, leaving a truncated non-executable `ffmpeg`). On the GitHub runner this is a ~60 MB download from GitHub itself → fine, but a failed download fails `bun install`.
  - 160 MB of ffmpeg is the bulk of the package; it triggers the >100 MB warning. Acceptable (warning only). Alternatives to slim: BtbN `FFmpeg-Builds` (autobuild tags get pruned → not reproducible), johnvansickle site (rolling URLs, not pinned).

## Recommended layout (both apps)

```jsonc
// package.json
"trustedDependencies": ["@embedded-postgres/linux-x64"],
"dependencies": { "@embedded-postgres/linux-x64": "18.7.0-beta.19", ... },
"scripts": { "postinstall": "bash scripts/fetch-services.sh" }  // Valkey build (+ ffmpeg download for PeerTube), sha256-verified, idempotent
// acde backend.files
["node_modules/@embedded-postgres/linux-x64/native", "vendor/valkey/bin", "vendor/ffmpeg"]
```
Backend start sequence: resolve binaries relative to `import.meta.dir`; `initdb` on first run into `$ACDE_APP_DATA/pg`; spawn `postgres -D … -k $ACDE_APP_SOCKETS -c listen_addresses=''`; poll socket until connectable; `CREATE DATABASE` if missing; spawn `valkey-server --port 0 --unixsocket $ACDE_APP_SOCKETS/redis.sock --dir $ACDE_APP_DATA/redis --appendonly yes`; then start the app. On SIGTERM: stop app, `SIGINT` postgres, `SIGTERM` valkey, all within 3 s. On start: clean up orphans (stale `postmaster.pid`, stale valkey via pidfile).

## Risks

1. **glibc of a source-built Valkey** = CI runner's (2.39). If the grader/Dopame image had an older glibc, valkey-server fails to start. Mitigation: build with an old-glibc toolchain is hard in CI; alternatively use the jammy prebuilt (glibc 2.34 but needs system libssl3/libsystemd/libzstd) or commit a binary built on an older distro. Check Dopame's glibc (`ldd --version` in `acdev vm`) early.
2. postinstall network fetches (Valkey source, ffmpeg) in CI: GitHub/codeload flakiness → add retries; pin sha256.
3. Orphaned children after SIGKILL (3 s grace) → stale lock / socket; must handle on startup.
4. ffmpeg static DNS limitation (PeerTube #6308).
5. Package size ~220 MB for PeerTube (warning only).
6. `@embedded-postgres` is a small single-maintainer project with "beta" versions; binaries are zonky-built and stable, and the version is lockfile-pinned. Fallback: zonky's Maven jars (`io.zonky.test.postgres:embedded-postgres-binaries-linux-amd64`, txz inside) via a pinned download.

## Cleanup

Deleted after the spike: `dl-valkey/` (38 MB tgz + 110 MB extracted), `build-valkey/`, `dl-ff/`, `ro-ff/`, `proj-ff/`, data dirs. Kept (`.spike/services/`, 84 MB total): `scripts/` (pgtest.mjs, redistest.mjs, bullmq.mjs), `proj/` (package.json + bun.lock with the trustedDependencies setup and node_modules incl. embedded-postgres), `ro-valkey/` (5.8 MB built binary), `dl-valkey-src/` (4 MB tarball).
