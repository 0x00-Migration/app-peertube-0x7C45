#!/bin/sh
# Put PeerTube's prebuilt web client into upstream/client/dist. Run by the root package.json "postinstall", after
# build-upstream.sh.
#
# The Angular client is not built here (its build wants an 8 GB heap and builds 41 locales); it is taken from the
# official release tarball of the same version, which contains the same source built by upstream. Only what the
# server serves is extracted, without source maps:
#
#   client/dist/en-US/, client/dist/zh-Hans-CN/   the two shipped UI languages (patch 0002 serves en-US for others)
#   client/dist/assets/                           images, fonts, the default icons
#   client/dist/standalone/                       the embed player (/videos/embed)
#   client/dist/locale/*.json                     server/player translations (the .xlf sources are left out)
#   client/dist/.dopame-stamp                     hash of the inputs; when it matches, nothing is done
#
# DOPAME_DOWNLOAD_CACHE=<dir> keeps the verified tarball there for the next run (off by default).
# PEERTUBE_SKIP_CLIENT=1 skips everything.
set -eu

VERSION=v8.3.2
URL=https://github.com/Chocobozzz/PeerTube/releases/download/$VERSION/peertube-$VERSION.tar.xz
# Computed from a verified download (xz -t OK), equal to the sha256 digest GitHub lists for the release asset.
SHA256=93103439e1c348cfdc6ce493843a9be4e2605c3a0607d2ecdac35ca88464ac13
LOCALES="en-US zh-Hans-CN"

if [ "${PEERTUBE_SKIP_CLIENT:-0}" = 1 ]; then
  echo "client-release: skipped (PEERTUBE_SKIP_CLIENT=1)"
  exit 0
fi

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
dist="$root/upstream/client/dist"
stamp="$dist/.dopame-stamp"

log() { echo "client-release: $*"; }
die() { echo "client-release: ERROR: $*" >&2; exit 1; }

[ -d "$root/upstream/client" ] || die "upstream/ is not checked out (run scripts/build-upstream.sh first)"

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

outputs_present() {
  for l in $LOCALES; do [ -s "$dist/$l/index.html" ] || return 1; done
  [ -s "$dist/standalone/videos/embed.html" ] && [ -d "$dist/assets" ] && [ -d "$dist/locale" ]
}

want=$( (echo "$VERSION $SHA256 $LOCALES"; cat "$0") | if command -v sha256sum >/dev/null 2>&1; then sha256sum; else shasum -a 256; fi | cut -d' ' -f1)
if [ -f "$stamp" ] && [ "$(cat "$stamp")" = "$want" ] && outputs_present; then
  log "up to date"
  exit 0
fi

start=$(date +%s)
tmp=$(mktemp -d "${TMPDIR:-/tmp}/peertube-client.XXXXXX")
trap 'rm -rf "$tmp"' EXIT INT TERM

if [ -n "${DOPAME_DOWNLOAD_CACHE:-}" ]; then
  mkdir -p "$DOPAME_DOWNLOAD_CACHE"
  tarball="$DOPAME_DOWNLOAD_CACHE/peertube-$VERSION.tar.xz"
else
  tarball="$tmp/peertube-$VERSION.tar.xz"
fi
log "downloading peertube-$VERSION.tar.xz"
download "$URL" "$tarball" "$SHA256" || die "could not download $URL with sha256 $SHA256"
xz -t "$tarball" || die "$tarball is not a valid xz archive"

top=peertube-$VERSION/client/dist
members="$top/assets $top/standalone $top/locale"
for l in $LOCALES; do members="$members $top/$l"; done
mkdir "$tmp/x"
# shellcheck disable=SC2086 # members is a list of archive paths without spaces
tar -xJf "$tarball" -C "$tmp/x" --exclude='*.map' --exclude='*.xlf' $members || die "could not extract the client"

new="$tmp/x/$top"
for l in $LOCALES; do [ -s "$new/$l/index.html" ] || die "the tarball has no $top/$l/index.html"; done
[ -s "$new/standalone/videos/embed.html" ] || die "the tarball has no $top/standalone/videos/embed.html"
[ -n "$(find "$new/locale" -name '*.json' | head -n 1)" ] || die "the tarball has no $top/locale/*.json"

echo "$want" > "$new/.dopame-stamp"
rm -rf "$dist"
mkdir -p "$(dirname "$dist")"
mv "$new" "$dist"
log "client/dist ($LOCALES): $(du -sh "$dist" | cut -f1) in $(($(date +%s) - start)) s"
