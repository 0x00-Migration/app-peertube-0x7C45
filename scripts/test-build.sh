#!/bin/sh
# End-to-end test of the build pipeline, the way CI runs it: clone the committed HEAD WITHOUT submodules, run
# `bun install --frozen-lockfile` twice (the root postinstall fetches and builds everything), check the result and
# run `acdev build`. Both installs run with a PATH that has no `node` (every PATH directory is mirrored with
# symlinks, minus node/npm/npx/corepack/pnpm/yarn), which proves the build never needs Node.
#
#   scripts/test-build.sh
#
# TEST_BUILD_TMP   work directory (default: a new mktemp -d). The clone (x/, ~1.5 GB) is deleted at the end;
#                  the logs (install-1.log, install-2.log, acdev-build.log) are kept there.
# TEST_BUILD_KEEP  set to 1 to keep the clone (for debugging).
# Downloads are not cached (DOPAME_DOWNLOAD_CACHE is unset for the installs), so run 1 is a cold build.
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
work=${TEST_BUILD_TMP:-$(mktemp -d)}
mkdir -p "$work"
x="$work/x"
nonode="$work/path-without-node"

fails=0
pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*"; fails=$((fails + 1)); }

cleanup() {
  if [ "${TEST_BUILD_KEEP:-0}" != 1 ]; then rm -rf "$x"; fi
  rm -rf "$nonode"
}
trap cleanup EXIT

# A PATH without node: bun's own directory first, then a mirror of every other PATH directory.
bun_bin=$(dirname "$(command -v bun)")
rm -rf "$nonode"
mkdir -p "$nonode"
old_ifs=$IFS
IFS=:
for d in $PATH; do
  [ -d "$d" ] || continue
  for f in "$d"/*; do
    n=${f##*/}
    case $n in node | nodejs | npm | npx | corepack | pnpm | yarn) continue ;; esac
    [ -e "$nonode/$n" ] || ln -s "$f" "$nonode/$n" 2>/dev/null || true
  done
done
IFS=$old_ifs
build_path="$bun_bin:$nonode"
if PATH=$build_path command -v node >/dev/null 2>&1; then fail "the test PATH still has node"; else pass "test PATH has no node"; fi

git config --global --list > "$work/gitconfig-before" 2>/dev/null || true

rm -rf "$x"
git clone -q --no-recurse-submodules "$root" "$x"
echo "clone of $(git -C "$x" rev-parse --short HEAD) in $x; logs in $work"

install() { # install <n>: bun install --frozen-lockfile in the clone, without node, without a download cache
  (cd "$x" && env -u DOPAME_DOWNLOAD_CACHE PATH="$build_path" bun install --frozen-lockfile) > "$work/install-$1.log" 2>&1
}

# Run 1 (cold: upstream/ is empty in the clone, nothing downloaded yet).
t0=$(date +%s)
if install 1; then
  pass "run 1: bun install --frozen-lockfile succeeded ($(($(date +%s) - t0)) s)"
else
  fail "run 1: bun install --frozen-lockfile failed ($(($(date +%s) - t0)) s); tail of $work/install-1.log:"
  tail -n 30 "$work/install-1.log"
fi
grep -E '^(build-upstream|client-release|valkey|ffmpeg|postinstall): ' "$work/install-1.log" | grep -E 'built|client/dist|installed|postgres' | sed 's/^/      /'

# Run 2 (warm: nothing changed, so every postinstall step must skip itself).
t0=$(date +%s)
if install 2; then
  secs=$(($(date +%s) - t0))
  pass "run 2: bun install --frozen-lockfile succeeded ($secs s)"
else
  secs=$(($(date +%s) - t0))
  fail "run 2: bun install --frozen-lockfile failed; tail of $work/install-2.log:"
  tail -n 30 "$work/install-2.log"
fi

u="$x/upstream"
nm_dir="$u/node_modules"
bun_dir="$nm_dir/.bun"

# (a) server build
for f in dist/server.js dist/core/initializers/constants.js dist/core/assets/default-audio-background.jpg \
  dist/locales/en-US/translation.json packages/core-utils/dist/index.js packages/models/dist/index.js .dopame-build-stamp; do
  if [ -s "$u/$f" ]; then pass "(a) upstream/$f exists"; else fail "(a) upstream/$f missing or empty"; fi
done
if grep -q "existsSync(path)" "$u/dist/core/lib/html/shared/page-html.js" 2>/dev/null; then
  pass "(a) patch 0002 (locale fallback) is in the build"
else fail "(a) patch 0002 not in dist/core/lib/html/shared/page-html.js"; fi

# (b) client from the release tarball: the two locales, the embed, locale jsons, no source maps, no other locales
c="$u/client/dist"
for f in en-US/index.html zh-Hans-CN/index.html standalone/videos/embed.html .dopame-stamp; do
  if [ -s "$c/$f" ]; then pass "(b) client/dist/$f exists"; else fail "(b) client/dist/$f missing"; fi
done
for f in en-US/index.html zh-Hans-CN/index.html standalone/videos/embed.html; do
  if grep -q '<!-- dopame head fixes' "$c/$f" 2>/dev/null; then pass "(b) client/dist/$f carries the head fixes"
  else fail "(b) client/dist/$f has no head fixes (scripts/head-fixes.ts)"; fi
done
if [ -n "$(find "$c/locale" -name '*.json' 2>/dev/null | head -n 1)" ]; then pass "(b) client/dist/locale/*.json present"
else fail "(b) client/dist/locale/*.json missing"; fi
n_map=$(find "$c" -name '*.map' -o -name '*.xlf' | wc -l)
if [ "$n_map" = 0 ]; then pass "(b) no .map/.xlf in client/dist"; else fail "(b) $n_map .map/.xlf files in client/dist"; fi
others=$(cd "$c" && ls | grep -vxE 'assets|standalone|locale|en-US|zh-Hans-CN' || true)
if [ -z "$others" ]; then pass "(b) only en-US and zh-Hans-CN in client/dist"; else fail "(b) unexpected in client/dist: $others"; fi

# (c) bundled services run
v="$x/vendor"
pg="$x/node_modules/@embedded-postgres/linux-x64/native/bin"
for cmd in "$v/valkey/bin/valkey-server --version" "$v/valkey/bin/valkey-cli --version" "$pg/postgres --version" \
  "$pg/initdb --version" "$v/ffmpeg/bin/ffmpeg -version" "$v/ffmpeg/bin/ffprobe -version"; do
  # shellcheck disable=SC2086 # cmd is a path without spaces and one flag
  if out=$($cmd 2>&1); then pass "(c) $(echo "$out" | head -n 1 | cut -c1-60)"; else fail "(c) $cmd failed: $out"; fi
done
if ldd "$v/valkey/bin/valkey-server" | grep -qvE 'linux-vdso|libc\.so|libm\.so|ld-linux'; then
  fail "(c) valkey-server links more than libc/libm: $(ldd "$v/valkey/bin/valkey-server" | tr '\n' ' ')"
else pass "(c) valkey-server links only libc/libm"; fi
if ldd "$pg/postgres" | grep -q 'not found'; then fail "(c) postgres has unresolved libraries"
else pass "(c) postgres libraries all resolve"; fi

# (d) production node_modules: dev dependencies and pruned packages absent, runtime packages present
for p in express bcrypt sharp bullmq ioredis pg sequelize fluent-ffmpeg; do
  if [ -e "$nm_dir/$p" ]; then pass "(d) node_modules/$p present"; else fail "(d) node_modules/$p missing"; fi
done
for p in mocha chai tsc-alias oxlint typescript webtorrent; do
  if [ -e "$nm_dir/$p" ]; then fail "(d) node_modules/$p present"; else pass "(d) node_modules/$p absent"; fi
done
for pat in 'typescript@*' '@typescript+typescript-*' 'webtorrent@*' 'node-datachannel@*' '@img+sharp-wasm32@*' '*musl*'; do
  # shellcheck disable=SC2086
  if ls -d "$bun_dir"/$pat >/dev/null 2>&1; then fail "(d) node_modules/.bun/$pat present"; else pass "(d) node_modules/.bun/$pat pruned"; fi
done
n_dangling=$(find "$nm_dir" -type l ! -exec test -e {} \; -print | wc -l)
if [ "$n_dangling" = 0 ]; then pass "(d) no dangling symlinks in node_modules"; else fail "(d) $n_dangling dangling symlinks in node_modules"; fi

# (e) native addons: only allowlisted packages (the list the build printed), and every one N-API
allow=$(sed -n 's/^build-upstream: native addon allowlist: //p' "$work/install-1.log" | tail -n 1)
echo "      allowlist printed by the build: ${allow:-<none>}"
bad=0
for f in $(cd "$u" && find node_modules -name '*.node' -type f | sort); do
  rel=${f##*/node_modules/}
  case $rel in @*) pkg=$(echo "$rel" | cut -d/ -f1-2) ;; *) pkg=$(echo "$rel" | cut -d/ -f1) ;; esac
  ok=0
  set -f
  for a in $allow; do
    # shellcheck disable=SC2254
    case $pkg in $a) ok=1 ;; esac
  done
  set +f
  if [ $ok = 0 ]; then echo "      not allowlisted: $f"; bad=1; continue; fi
  syms=$(nm -D "$u/$f" 2>/dev/null || true)
  if ! echo "$syms" | grep -Eq ' (T napi_register_module_v1|U napi_module_register)$' || echo "$syms" | grep -Eq ' U _ZN(2v8|4node)'; then
    echo "      not N-API: $f"; bad=1
  fi
done
if [ -n "$allow" ] && [ $bad = 0 ]; then pass "(e) native addons all allowlisted and N-API"; else fail "(e) native addon check"; fi

# (f) second run is a no-op
for step in build-upstream client-release valkey ffmpeg; do
  if grep -q "^$step: up to date" "$work/install-2.log"; then pass "(f) run 2: $step up to date"
  else fail "(f) run 2: $step did not print 'up to date'"; fi
done
if [ "$secs" -lt 30 ]; then pass "(f) run 2 took $secs s (< 30 s)"; else fail "(f) run 2 took $secs s (>= 30 s)"; fi

# (g) global git config untouched; the install left the clone's tracked files alone
git config --global --list > "$work/gitconfig-after" 2>/dev/null || true
if cmp -s "$work/gitconfig-before" "$work/gitconfig-after"; then pass "(g) global git config unchanged"
else fail "(g) global git config changed:"; diff "$work/gitconfig-before" "$work/gitconfig-after" || true; fi
st=$(git -C "$x" status --porcelain --ignore-submodules=dirty)
if [ -z "$st" ]; then pass "(g) clone has no changes outside upstream/"; else fail "(g) clone changed:"; echo "$st"; fi

# (h) acdev build
if command -v acdev >/dev/null 2>&1; then
  if (cd "$x" && acdev build) > "$work/acdev-build.log" 2>&1; then pass "(h) acdev build: $(tail -n 1 "$work/acdev-build.log")"
  else fail "(h) acdev build failed:"; tail -n 20 "$work/acdev-build.log"; fi
else
  fail "(h) acdev not on PATH"
fi

echo "sizes: upstream/node_modules $(du -sh "$nm_dir" 2>/dev/null | cut -f1), upstream/dist $(du -sh "$u/dist" 2>/dev/null | cut -f1)," \
  "packages/*/dist $(du -csh "$u"/packages/*/dist 2>/dev/null | tail -n 1 | cut -f1), client/dist $(du -sh "$c" 2>/dev/null | cut -f1)," \
  "valkey $(du -sh "$v/valkey" 2>/dev/null | cut -f1), ffmpeg $(du -sh "$v/ffmpeg" 2>/dev/null | cut -f1)," \
  "embedded-postgres $(du -sh "$pg/.." 2>/dev/null | cut -f1)"

if [ $fails = 0 ]; then echo "test-build: PASS"; else echo "test-build: FAIL ($fails)"; exit 1; fi
