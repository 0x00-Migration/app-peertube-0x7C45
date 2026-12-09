#!/bin/sh
# Build Valkey (the Redis server PeerTube's job queue and cache use) from a pinned, sha256-verified source tarball
# into vendor/valkey/bin/{valkey-server,valkey-cli}. Run by the root package.json "postinstall".
#
#   vendor/valkey/bin/valkey-server   stripped, links only libc/libm (no TLS, no systemd)
#   vendor/valkey/bin/valkey-cli
#   vendor/valkey/.stamp              hash of the inputs (version, sha256, this script); when it matches and the
#                                     binaries run, the build is skipped
#
# Needs a C toolchain (cc, make) and curl. DOPAME_DOWNLOAD_CACHE=<dir> keeps the verified tarball there for the next
# run (off by default). VALKEY_SKIP_BUILD=1 skips everything.
set -eu

VERSION=9.0.8
URL=https://codeload.github.com/valkey-io/valkey/tar.gz/refs/tags/$VERSION
SHA256=bd14f6fb0ee8d5c0e7e78073ef9cb24168bddebbe1b0fbf057e1b8d4f342b585

if [ "${VALKEY_SKIP_BUILD:-0}" = 1 ]; then
  echo "valkey: skipped (VALKEY_SKIP_BUILD=1)"
  exit 0
fi

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
out="$root/vendor/valkey"
stamp="$out/.stamp"

log() { echo "valkey: $*"; }
die() { echo "valkey: ERROR: $*" >&2; exit 1; }

retry() { # retry <command...>: up to 5 attempts
  n=1
  until "$@"; do
    [ $n -ge 5 ] && return 1
    log "attempt $n failed: $*; retrying in $((n * 5)) s"
    sleep $((n * 5))
    n=$((n + 1))
  done
}

sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }

# download <url> <file> <sha256>: resumable, retried, verified; a file with the wrong checksum is deleted
download() {
  if [ -f "$2" ] && [ "$(sha256 "$2")" = "$3" ]; then return 0; fi
  fetch_once() {
    curl -fsSL --connect-timeout 30 --retry 3 --retry-delay 5 --retry-all-errors -C - -o "$2" "$1" || return 1
    if [ "$(sha256 "$2")" != "$3" ]; then
      log "checksum mismatch for $1 (got $(sha256 "$2")); deleting and retrying"
      rm -f "$2"
      return 1
    fi
  }
  retry fetch_once "$1" "$2" "$3"
}

want=$( (echo "$VERSION $SHA256"; cat "$0") | if command -v sha256sum >/dev/null 2>&1; then sha256sum; else shasum -a 256; fi | cut -d' ' -f1)
if [ -f "$stamp" ] && [ "$(cat "$stamp")" = "$want" ] &&
  "$out/bin/valkey-server" --version >/dev/null 2>&1 && "$out/bin/valkey-cli" --version >/dev/null 2>&1; then
  log "up to date ($("$out/bin/valkey-server" --version | cut -d' ' -f1-3))"
  exit 0
fi

command -v make >/dev/null 2>&1 || die "make is required to build Valkey"
command -v cc >/dev/null 2>&1 || command -v gcc >/dev/null 2>&1 || die "a C compiler (cc/gcc) is required to build Valkey"

start=$(date +%s)
tmp=$(mktemp -d "${TMPDIR:-/tmp}/valkey-build.XXXXXX")
trap 'rm -rf "$tmp"' EXIT INT TERM

if [ -n "${DOPAME_DOWNLOAD_CACHE:-}" ]; then
  mkdir -p "$DOPAME_DOWNLOAD_CACHE"
  tarball="$DOPAME_DOWNLOAD_CACHE/valkey-$VERSION.tar.gz"
else
  tarball="$tmp/valkey-$VERSION.tar.gz"
fi
log "downloading Valkey $VERSION source"
download "$URL" "$tarball" "$SHA256" || die "could not download $URL with sha256 $SHA256"

mkdir "$tmp/src"
tar -xzf "$tarball" -C "$tmp/src" --strip-components=1 || die "could not extract $tarball"
jobs=$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 2)
log "building (make -j$jobs BUILD_TLS=no USE_SYSTEMD=no)"
make -C "$tmp/src" -j"$jobs" BUILD_TLS=no USE_SYSTEMD=no > "$tmp/make.log" 2>&1 || {
  tail -n 40 "$tmp/make.log" >&2
  die "make failed"
}

mkdir -p "$tmp/bin"
for b in valkey-server valkey-cli; do
  cp "$tmp/src/src/$b" "$tmp/bin/$b"
  if command -v strip >/dev/null 2>&1; then strip "$tmp/bin/$b"; fi
  "$tmp/bin/$b" --version >/dev/null || die "the built $b does not run"
done

rm -rf "$out"
mkdir -p "$out"
mv "$tmp/bin" "$out/bin"
echo "$want" > "$stamp"
log "built $("$out/bin/valkey-server" --version | cut -d' ' -f1-3) in $(($(date +%s) - start)) s"
