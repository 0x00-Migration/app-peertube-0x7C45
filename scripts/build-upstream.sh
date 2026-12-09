#!/bin/sh
# Fetch, patch and build the PeerTube server in upstream/. Run by the root package.json "postinstall"
# (scripts/postinstall.sh, step 1 of 7; then the web client, the head fixes, Valkey, ffmpeg and the PostgreSQL check),
# so a plain `bun install` (CI: `bun install --frozen-lockfile` on a clone without submodules) produces everything the
# app ships; this step makes:
#
#   upstream/dist/                  server build (tsc -b server/tsconfig.json + tsc-alias, plus the files
#                                   scripts/build/server.sh copies: core/static, core/assets, locales, upgrade.sh)
#   upstream/packages/*/dist/       the workspace packages the server imports (built by tsc -b as references)
#   upstream/node_modules/          production dependencies only (installed with --ignore-scripts), pruned (below)
#   upstream/.dopame-build-stamp    hash of the inputs below; when it matches, the build is skipped
#
# Stamp inputs: patches/*.patch, scripts/upstream-commit, this script, the Bun version.
# The web client is not built: scripts/client-release.sh takes it from the release tarball.
# Node is never run: tsc and tsc-alias run under `bun --bun`, which ignores their `#!/usr/bin/env node` shebangs.
# PEERTUBE_SKIP_UPSTREAM_BUILD=1 skips everything.
set -eu

if [ "${PEERTUBE_SKIP_UPSTREAM_BUILD:-0}" = 1 ]; then
  echo "build-upstream: skipped (PEERTUBE_SKIP_UPSTREAM_BUILD=1)"
  exit 0
fi

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
up="$root/upstream"
stamp="$up/.dopame-build-stamp"
commit=$(tr -d ' \n' < "$root/scripts/upstream-commit")
url=https://github.com/Chocobozzz/PeerTube.git

# Native addons allowed in upstream/node_modules: shell patterns matched against the package name. Each .node file
# must also be N-API (see is_napi), which Bun loads; addons built against Node's V8 ABI are not.
#   bcrypt                                  password hashes (prebuilds/linux-x64/bcrypt.glibc.node)
#   @img/sharp-linux-x64                    sharp (thumbnails, previews, avatars)
#   @msgpackr-extract/msgpackr-extract-*    optional fast path of msgpackr (bullmq)
#   @napi-rs/nice-*                         thread priority of piscina workers (sharp, torrent creation)
#   bufferutil, utf-8-validate              optional ws speedups (socket.io, tracker)
#   fs-native-extensions                    file locking of random-access-file (torrent file storage)
NAPI_ALLOWLIST='bcrypt @img/sharp-linux-x64 @msgpackr-extract/msgpackr-extract-* @napi-rs/nice-* bufferutil utf-8-validate fs-native-extensions'

# Production packages removed after the install (directory names in node_modules/.bun, shell patterns). None is
# loaded when the server starts with our configuration:
#   typescript, @typescript/typescript-*     optional peer of i18next, pulled into production; 30 MB, types only
#   @img/sharp-wasm32                        sharp's WebAssembly fallback; the native linux-x64 build is used
#   *musl*                                   musl builds of sharp/libvips and @napi-rs/nice (Dopame OS is glibc)
#   webtorrent, utp-native, webrtc-polyfill, node-datachannel
#                                            P2P download of torrent/magnet imports (imports are off; webtorrent is
#                                            imported lazily only for them); node-datachannel would need its
#                                            install script, which is not run
PRUNE='typescript@* @typescript+typescript-* @img+sharp-wasm32@* @img+sharp-linuxmusl-* @img+sharp-libvips-linuxmusl-* @napi-rs+nice-linux-x64-musl@* webtorrent@* utp-native@* webrtc-polyfill@* node-datachannel@*'

log() { echo "build-upstream: $*"; }
die() { echo "build-upstream: ERROR: $*" >&2; exit 1; }

retry() { # retry <command...>: up to 4 attempts (network to GitHub/npm is sometimes flaky)
  n=1
  until "$@"; do
    [ $n -ge 4 ] && return 1
    log "attempt $n failed: $*; retrying in $((n * 5)) s"
    sleep $((n * 5))
    n=$((n + 1))
  done
}

sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum; else shasum -a 256; fi | cut -d' ' -f1; }

inputs_hash() {
  (
    cd "$root"
    for f in patches/*.patch scripts/upstream-commit scripts/build-upstream.sh; do
      [ -e "$f" ] || continue
      echo "== $f"
      cat "$f"
    done
    echo "== bun $(bun --version)"
  ) | sha256
}

outputs_present() {
  [ -d "$up/node_modules/express" ] &&
    [ -s "$up/dist/server.js" ] &&
    [ -s "$up/dist/core/assets/default-audio-background.jpg" ] &&
    [ -d "$up/dist/locales" ] &&
    [ -s "$up/packages/core-utils/dist/index.js" ]
}

# git:// and ssh:// GitHub URLs -> https, for this process tree only (never the global git config).
export GIT_CONFIG_COUNT=2
export GIT_CONFIG_KEY_0=url.https://github.com/.insteadOf GIT_CONFIG_VALUE_0=git://github.com/
export GIT_CONFIG_KEY_1=url.https://github.com/.insteadOf GIT_CONFIG_VALUE_1=ssh://git@github.com/

# 1. Fetch upstream at the pinned commit (only if it is not checked out yet; never --recursive).
if [ ! -f "$up/package.json" ]; then
  if git -C "$root" rev-parse --git-dir >/dev/null 2>&1 && git -C "$root" ls-files --stage upstream | grep -q '^160000'; then
    gitlink=$(git -C "$root" ls-files --stage upstream | cut -d' ' -f2)
    [ "$gitlink" = "$commit" ] || die "submodule upstream points at $gitlink but scripts/upstream-commit says $commit"
    log "fetching upstream (git submodule update --init --depth 1)"
    retry git -C "$root" -c http.version=HTTP/1.1 submodule update --init --depth 1 upstream ||
      die "could not fetch the upstream submodule"
  else
    log "fetching upstream $commit from $url"
    rm -rf "$up"
    git init -q "$up"
    git -C "$up" remote add origin "$url"
    retry git -C "$up" -c http.version=HTTP/1.1 fetch -q --depth 1 origin "$commit" || die "could not fetch $commit"
    git -C "$up" checkout -q --detach FETCH_HEAD
  fi
fi
head=$(git -C "$up" rev-parse HEAD)
[ "$head" = "$commit" ] || die "upstream/ is at $head, expected $commit (scripts/upstream-commit)"

# 2. Up to date?
want=$(inputs_hash)
if [ -f "$stamp" ] && [ "$(cat "$stamp")" = "$want" ] && outputs_present; then
  log "up to date"
  exit 0
fi

start=$(date +%s)
rm -f "$stamp"

# 3. Patches on a clean tree. reset also removes untracked files such as the bun.lock of an earlier build (ignored
# build outputs are kept and rebuilt below; client/dist is left for client-release.sh).
"$root/scripts/patches.sh" reset
"$root/scripts/patches.sh" apply

# All node_modules directories of the workspace are recreated, so packages removed by a patch or pruned below do not
# linger (bun install does not delete them).
clear_node_modules() {
  rm -rf "$up/node_modules" "$up/server/node_modules"
  for d in "$up"/packages/*/node_modules; do rm -rf "$d"; done
}

# 4. All dependencies of the server workspaces (TypeScript and the type packages are needed for the build).
# --frozen-lockfile installs exactly what the patched bun.lock pins and fails if it does not match package.json.
# --ignore-scripts: no dependency needs its install script (the native addons used ship N-API prebuilds).
log "installing upstream dependencies"
clear_node_modules
(cd "$up" && retry bun install --frozen-lockfile --ignore-scripts) || die "bun install in upstream/ failed"

# 5. Server build: what upstream scripts/build/server.sh does, without npm. The last line of that script (copy
# client/src/assets into client/dist) is left out: the release client already contains its built assets.
log "building the server (tsc -b, tsc-alias)"
rm -rf "$up/dist" "$up"/packages/*/dist
(cd "$up" && bun --bun node_modules/.bin/tsc -b server/tsconfig.json) || die "tsc -b server/tsconfig.json failed"
(cd "$up" && bun --bun node_modules/.bin/tsc-alias --project server/tsconfig.json) || die "tsc-alias failed"
(cd "$up" &&
  cp -r server/core/static server/core/assets dist/core &&
  cp -r server/locales dist &&
  cp server/scripts/upgrade.sh dist/scripts) || die "copying the server assets failed"
[ -s "$up/dist/server.js" ] || die "dist/server.js missing"
log "dist: $(find "$up/dist" -name '*.js' | wc -l) .js files"

# 6. Drop dev dependencies: reinstall production dependencies only into empty node_modules.
log "installing production dependencies"
clear_node_modules
(cd "$up" && retry bun install --frozen-lockfile --production --ignore-scripts) ||
  die "bun install --production in upstream/ failed"

# 7. Prune: the packages listed in PRUNE, prebuilt addons for other platforms, musl and V8-ABI addons, test coverage
# reports.
# Symlinks left pointing at removed packages are deleted.
bun_dir="$up/node_modules/.bun"
[ -d "$bun_dir" ] || die "node_modules/.bun missing (bun no longer uses the isolated layout?)"
set -f
for pat in $PRUNE; do
  set +f
  # shellcheck disable=SC2086
  for d in "$bun_dir"/$pat; do
    if [ -e "$d" ]; then rm -rf "$d"; fi
  done
  set -f
done
set +f
find "$bun_dir" -type d -path '*/prebuilds/*' -prune ! -name linux-x64 -exec rm -rf {} +
find "$bun_dir" -type f -name '*.musl.node' -delete
# msgpackr-extract also ships node.abi115.*.node, built against Node 20's V8 ABI; Bun loads the node.napi.* one
find "$bun_dir" -type f -path '*/@msgpackr-extract/*' -name 'node.abi*.node' -delete
rm -rf "$bun_dir"/fluent-ffmpeg@*/node_modules/fluent-ffmpeg/coverage
for d in "$up/node_modules" "$up/server/node_modules" "$up"/packages/*/node_modules; do
  if [ -d "$d" ]; then find "$d" -type l ! -exec test -e {} \; -delete; fi
done
[ -d "$up/node_modules/express" ] || die "node_modules/express missing after pruning"
log "node_modules: $(du -sh "$up/node_modules" | cut -f1)"

# 8. Native addons: every *.node must belong to an allowlisted package and be N-API.
allowed() { # allowed <package>: does it match a pattern in NAPI_ALLOWLIST?
  set -f
  for pat in $NAPI_ALLOWLIST; do
    # shellcheck disable=SC2254
    case $1 in $pat) set +f; return 0 ;; esac
  done
  set +f
  return 1
}
is_napi() { # is_napi <file>: registers as an N-API module and uses no V8/Node C++ symbols
  # N-API modules either export napi_register_module_v1 or call napi_module_register from a constructor (the older
  # NAPI_MODULE macro: bcrypt, bufferutil, utf-8-validate). Modules built against Node's V8 ABI import _ZN2v8*/node::.
  syms=$(nm -D "$1" 2>/dev/null) || return 1
  echo "$syms" | grep -Eq ' (T napi_register_module_v1|U napi_module_register)$' || return 1
  ! echo "$syms" | grep -Eq ' U _ZN(2v8|4node)'
}
package_of() { # package_of <path>: the package name after the last node_modules/
  rel=${1##*/node_modules/}
  case $rel in
    @*) echo "$rel" | cut -d/ -f1-2 ;;
    *) echo "$rel" | cut -d/ -f1 ;;
  esac
}
bad=""
for f in $(cd "$up" && find node_modules -name '*.node' -type f | sort); do
  pkg=$(package_of "$f")
  if ! allowed "$pkg"; then
    bad="$bad
  $f (package $pkg is not on the allowlist)"
    continue
  fi
  is_napi "$up/$f" && continue
  bad="$bad
  $f (not N-API, or uses V8/Node C++ symbols)"
done
[ -z "$bad" ] || die "native addons that Bun cannot load:$bad"
log "native addon allowlist: $NAPI_ALLOWLIST"

# 9. Done.
echo "$want" > "$stamp"
log "built in $(($(date +%s) - start)) s"
