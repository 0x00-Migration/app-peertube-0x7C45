#!/bin/sh
# The root package.json "postinstall": everything the app ships besides its own code. Each step is idempotent and
# skips itself when its inputs have not changed, so a second `bun install` does nothing.
#
#   1. scripts/build-upstream.sh   PeerTube server: fetch, patch, install, tsc build, production node_modules
#   2. scripts/client-release.sh   PeerTube web client from the release tarball (en-US, zh-Hans-CN)
#      scripts/web-public.sh       the client again in vendor/web/client, as the app's public files (ES modules)
#      scripts/head-fixes.ts       the page fixes of src/client-fixes/head inlined at the top of the index.html files
#   3. scripts/valkey.sh           Valkey (Redis) server built from source
#   4. scripts/ffmpeg.sh           static ffmpeg + ffprobe
#   5. PostgreSQL check            @embedded-postgres/linux-x64 is a dependency of this package; its own postinstall
#                                  (allowed by "trustedDependencies") creates the library symlinks postgres needs.
#                                  The script ignores its errors, so the binaries are run here to fail loudly.
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)

sh "$root/scripts/build-upstream.sh"
sh "$root/scripts/client-release.sh"
sh "$root/scripts/web-public.sh"
bun "$root/scripts/head-fixes.ts"
sh "$root/scripts/valkey.sh"
sh "$root/scripts/ffmpeg.sh"

pg="$root/node_modules/@embedded-postgres/linux-x64/native"
for b in postgres initdb pg_ctl; do
  "$pg/bin/$b" --version >/dev/null 2>&1 || {
    "$pg/bin/$b" --version >&2 || true
    echo "postinstall: ERROR: $pg/bin/$b does not run (library symlinks missing? is @embedded-postgres/linux-x64 in" \
      "trustedDependencies?)" >&2
    exit 1
  }
done
echo "postinstall: $("$pg/bin/postgres" --version)"
