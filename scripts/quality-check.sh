#!/bin/sh
# The 「优秀」 stability checks, in about 20 minutes:
#
#   1. the end-to-end tests (e2e/, `acdev test`) twice in a row on the same data directory: pass 1 starts from an empty
#      one (setup page, root's password), pass 2 runs on the data pass 1 left (root exists, its videos, channels,
#      playlists and comments are there). After each pass every backend line of every app session is searched for
#      "unhandled", "uncaught" and "Error:" (allowlist below), and the pages' logs for uncaught errors;
#   2. quality/stability.e2e.ts (PEERTUBE_QUALITY=1): a video, a channel, a playlist and a comment survive a full quit;
#      closing the last window shuts the backend down cleanly with no PostgreSQL, Valkey or ffmpeg of the data
#      directory left, and reopening works; a ≥ 200 MB upload completes and plays (times and memory printed);
#   3. no process of any data directory of this run is left at the end.
#
#   scripts/quality-check.sh
#
# QUALITY_OUT   where the data, logs and screenshots go (default: a new mktemp -d); printed at the start. The data
#               directories (~1 GB with the large upload) are deleted at the end unless QUALITY_KEEP=1.
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
out=${QUALITY_OUT:-$(mktemp -d)}
mkdir -p "$out"
cd "$root"

fails=0
pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*"; fails=$((fails + 1)); }

echo "quality-check: data, logs and screenshots in $out"
home="$out/home"
rm -rf "$home"

# The run's summary line, e.g. "acdev test: 7 tests in 1 file: 7 passed, 0 failed".
summary() { grep '^acdev test: [0-9]* tests* in' "$1" | tail -n 1; }
# Every test of the run ran and passed (none failed, skipped or filtered out).
all_passed() {
  _s=$(summary "$1")
  _n=$(echo "$_s" | sed -n 's/^acdev test: \([0-9]*\) tests\{0,1\} in [0-9]* files\{0,1\}: \([0-9]*\) passed, 0 failed$/\1 \2/p')
  [ -n "$_n" ] && [ "${_n% *}" = "${_n#* }" ]
}

# Backend lines that are expected, each for a reason (and nothing else is allowed):
#  - "a corrupt upload fails without crashing" uploads random bytes on purpose: PeerTube's upload validator logs the
#    ffprobe failure ("Invalid input file in videosAddResumableValidator", its stack starts with "Error: ffprobe exited
#    with code 1") and answers 422 "Video file unreadable.";
#  - the same test uploads a video cut after a third of its bytes: the thumbnail is taken from the middle of the stated
#    duration, where the data is missing, so ffmpeg fails ("Error in ffmpeg." with "Error: ffmpeg exited with code
#    234 ... Conversion failed!"); PeerTube keeps the default thumbnail and publishes the video.
allowed='"stack": "Error: ffprobe exited with code 1\\n|"stack": "Error: ffmpeg exited with code 234: .*Conversion failed!'

# Backend lines of the saved session logs that name an error (the runtime prefixes them with "[peertube#backend]").
bad_lines() { # $1 = logs dir, $2 = pattern
  if [ -d "$1" ]; then grep -h 'peertube#backend' "$1"/*.log 2>/dev/null | grep -E "$2" | grep -Ev "$allowed" || true; fi
}
allowed_lines() { # $1 = logs dir
  if [ -d "$1" ]; then grep -h 'peertube#backend' "$1"/*.log 2>/dev/null | grep -E "$allowed" | wc -l; else echo 0; fi
}

# Uncaught errors ("page error") and unhandled rejections of the pages.
page_errors() { # $1 = logs dir
  if [ -d "$1" ]; then grep -h -E 'page error|[Uu]nhandled rejection' "$1"/*.log 2>/dev/null | grep -v 'peertube#backend' || true; fi
}

# Processes of the data directories of this run (PostgreSQL and Valkey run in them, ffmpeg names their files), and
# any PostgreSQL / Valkey / ffmpeg started from this project's builds (~/.cache/acdev/dev/<project>-<hash>/backend/ and
# test*/backend/: acdev test's own sessions keep their data in temporary folders of their own). Stop your own
# `acdev dev` of this project before running the script.
project=$(basename "$root")
leftovers() {
  for p in /proc/[0-9]*; do
    cwd=$(readlink "$p/cwd" 2>/dev/null || true)
    cmd=$({ tr '\0' ' ' < "$p/cmdline"; } 2>/dev/null || true)
    case "$cwd" in "$out"/*) echo "${p#/proc/} $cmd" | cut -c1-200; continue ;; esac
    case "$cmd" in
      *postgres*"$out"/* | *valkey*"$out"/* | *ffmpeg*"$out"/*) echo "${p#/proc/} $cmd" | cut -c1-200 ;;
      */"$project"-*/backend/*postgres* | */"$project"-*/backend/*valkey* | */"$project"-*/backend/*ffmpeg*)
        echo "${p#/proc/} $cmd" | cut -c1-200 ;;
    esac
  done
}

for n in 1 2; do
  t0=$(date +%s)
  dir="$out/pass$n"
  rm -rf "$dir"
  mkdir -p "$dir"
  if PEERTUBE_E2E_HOME="$home" PEERTUBE_E2E_LOGS="$dir/logs" PEERTUBE_E2E_EVIDENCE="$dir/evidence" \
    acdev test e2e/ --timeout 300000 > "$dir/test.log" 2>&1 && all_passed "$dir/test.log"; then
    pass "pass $n: $(summary "$dir/test.log") ($(($(date +%s) - t0)) s)"
  else
    fail "pass $n: acdev test e2e/ failed: $(summary "$dir/test.log"); see $dir/test.log"
  fi
  grep -E '^(setup page shown|"E2E video|played to|truncated upload|navigator.language)' "$dir/test.log" | sed 's/^/      /' || true
  sessions=$(find "$dir/logs" -name '*.log' 2>/dev/null | wc -l)
  hits=$(bad_lines "$dir/logs" '[Uu]nhandled|[Uu]ncaught|Error:')
  if [ -z "$hits" ]; then
    pass "pass $n: no unhandled/uncaught/Error: line in the backend logs of $sessions app sessions ($(allowed_lines "$dir/logs") allowlisted corrupt-upload lines)"
  else
    fail "pass $n: backend logs name errors:"; echo "$hits" | cut -c1-300 | head -n 20
  fi
  hits=$(page_errors "$dir/logs")
  if [ -z "$hits" ]; then pass "pass $n: no page error in the logs of $sessions app sessions"
  else fail "pass $n: page errors:"; echo "$hits" | cut -c1-300 | head -n 20; fi
  # The last session's backend may still be in its bounded shutdown (≤ 2.7 s) when acdev test returns.
  sleep 4
  hits=$(leftovers)
  if [ -z "$hits" ]; then pass "pass $n: no PostgreSQL/Valkey/ffmpeg process of the data directories left"
  else fail "pass $n: processes left:"; echo "$hits"; fi
done
# Pass 2 ran on pass 1's data: its first test found root already set up (printed above: "setup page shown: false").
if grep -q '^setup page shown: true' "$out/pass1/test.log" && grep -q '^setup page shown: false' "$out/pass2/test.log"; then
  pass "pass 1 set root's password on an empty data directory, pass 2 found it set (same data)"
else
  fail "pass 1 / pass 2 did not run on one data directory (setup page lines missing)"
fi

dir="$out/stability"
rm -rf "$dir"
mkdir -p "$dir"
t0=$(date +%s)
if PEERTUBE_QUALITY=1 PEERTUBE_QUALITY_OUT="$dir/shots" PEERTUBE_E2E_LOGS="$dir/logs" PEERTUBE_E2E_EVIDENCE="$dir/evidence" \
  acdev test quality/stability.e2e.ts --timeout 600000 > "$dir/test.log" 2>&1; then
  pass "stability: $(summary "$dir/test.log") ($(($(date +%s) - t0)) s)"
else
  fail "stability: $(summary "$dir/test.log"); see $dir/test.log"
fi
all_passed "$dir/test.log" || fail "stability: not every check ran and passed"
sed -n 's/^quality: /      /p' "$dir/test.log"
hits=$(bad_lines "$dir/logs" '[Uu]nhandled|[Uu]ncaught|Error:')
if [ -z "$hits" ]; then pass "stability: no unhandled/uncaught/Error: line in the backend logs"
else fail "stability: backend logs name errors:"; echo "$hits" | cut -c1-300 | head -n 20; fi
hits=$(page_errors "$dir/logs")
if [ -z "$hits" ]; then pass "stability: no page error"
else fail "stability: page errors:"; echo "$hits" | cut -c1-300 | head -n 20; fi

sleep 4
hits=$(leftovers)
if [ -z "$hits" ]; then pass "no process of this run's data directories left"
else fail "processes left:"; echo "$hits"; fi

if [ "${QUALITY_KEEP:-0}" != 1 ]; then rm -rf "$home"; fi

if [ $fails = 0 ]; then echo "quality-check: PASS"; else echo "quality-check: FAIL ($fails)"; exit 1; fi
