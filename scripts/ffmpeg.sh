#!/bin/sh
# Download static ffmpeg and ffprobe (PeerTube transcodes uploads and reads their metadata with them) into
# vendor/ffmpeg/bin/. Run by the root package.json "postinstall".
#
#   vendor/ffmpeg/bin/ffmpeg, vendor/ffmpeg/bin/ffprobe   ffmpeg 7.0.2, statically linked (johnvansickle builds)
#   vendor/ffmpeg/.stamp                                  hash of the inputs; when it matches and both run, nothing
#                                                         is done
#
# Source: the assets of release b6.1.1 of github.com/eugeneware/ffmpeg-static, the ones the npm packages
# ffmpeg-static@5.3.0 and @derhuerst/ffprobe-static@5.3.0 download in their install scripts. Those packages are not
# used: their scripts need trusting, do not retry and do not verify what they download; here both files are
# sha256-pinned and the download is resumed and retried.
#
# DOPAME_DOWNLOAD_CACHE=<dir> keeps the verified downloads there for the next run (off by default).
# FFMPEG_SKIP_DOWNLOAD=1 skips everything.
set -eu

RELEASE=https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1
FFMPEG_SHA256=bfe8a8fc511530457b528c48d77b5737527b504a3797a9bc4866aeca69c2dffa  # ffmpeg-linux-x64.gz
FFPROBE_SHA256=25d9b6ccb05e3d9de9e04e31e2506d8dd7f9f0418981965ac6df12e8d3afd067 # ffprobe-linux-x64.gz

if [ "${FFMPEG_SKIP_DOWNLOAD:-0}" = 1 ]; then
  echo "ffmpeg: skipped (FFMPEG_SKIP_DOWNLOAD=1)"
  exit 0
fi

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
out="$root/vendor/ffmpeg"
stamp="$out/.stamp"

log() { echo "ffmpeg: $*"; }
die() { echo "ffmpeg: ERROR: $*" >&2; exit 1; }

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) ;;
  *) die "only linux-x64 is supported (this is $(uname -s)-$(uname -m))" ;;
esac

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

runs() { "$out/bin/ffmpeg" -version >/dev/null 2>&1 && "$out/bin/ffprobe" -version >/dev/null 2>&1; }

want=$( (echo "$RELEASE $FFMPEG_SHA256 $FFPROBE_SHA256"; cat "$0") | if command -v sha256sum >/dev/null 2>&1; then sha256sum; else shasum -a 256; fi | cut -d' ' -f1)
if [ -f "$stamp" ] && [ "$(cat "$stamp")" = "$want" ] && runs; then
  log "up to date ($("$out/bin/ffmpeg" -version | head -n 1 | cut -d' ' -f1-3))"
  exit 0
fi

start=$(date +%s)
tmp=$(mktemp -d "${TMPDIR:-/tmp}/ffmpeg-dl.XXXXXX")
trap 'rm -rf "$tmp"' EXIT INT TERM
cache=${DOPAME_DOWNLOAD_CACHE:-$tmp}
mkdir -p "$cache" "$tmp/bin"

for b in ffmpeg ffprobe; do
  if [ $b = ffmpeg ]; then sum=$FFMPEG_SHA256; else sum=$FFPROBE_SHA256; fi
  log "downloading $b-linux-x64.gz"
  download "$RELEASE/$b-linux-x64.gz" "$cache/$b-linux-x64.gz" "$sum" || die "could not download $RELEASE/$b-linux-x64.gz with sha256 $sum"
  gzip -dc "$cache/$b-linux-x64.gz" > "$tmp/bin/$b" || die "could not decompress $b-linux-x64.gz"
  chmod 755 "$tmp/bin/$b"
  "$tmp/bin/$b" -version >/dev/null || die "the downloaded $b does not run"
done

rm -rf "$out"
mkdir -p "$out"
mv "$tmp/bin" "$out/bin"
echo "$want" > "$stamp"
log "installed $("$out/bin/ffmpeg" -version | head -n 1 | cut -d' ' -f1-3) in $(($(date +%s) - start)) s"
