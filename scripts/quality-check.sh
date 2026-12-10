#!/bin/sh
# The 「优秀」 stability checks, in about 11 minutes:
#
#   1. the end-to-end tests (e2e/, `acdev test`: the core features and the app's actions) twice in a row on the same
#      data directories: pass 1 starts from empty ones (setup page, root's password), pass 2 runs on the data pass 1
#      left (root exists, its videos, channels, playlists and comments are there). After each pass every backend line of every app session is searched for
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
#  - "a corrupt upload fails without crashing" uploads text named .mp4 on purpose: PeerTube's upload validator logs the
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

# PeerTube's own (winston) "error:" lines. Each session logs one for the SMTP server it is not given (no mail on a
# desktop); the corrupt-upload session logs one per deliberate bad upload ("Invalid input file in
# videosAddResumableValidator", "Error in ffmpeg."). Anything else is a failure.
winston_allowed='error: Cannot use SMTP server because of lack of configuration|error: Invalid input file in videosAddResumableValidator|error: Error in ffmpeg\.'

# The logs must be there and be real before anything is searched in them: $2 session logs, each with the runtime's
# "[peertube#backend] started (pid …)" line, $3 backend starts in all, and the allowlisted lines exactly $4 times, all
# in one session's log (the corrupt-upload test's), as are its winston "error:" lines.
check_logs() { # $1 = label, $2 = logs dir, $3 = sessions, $4 = backend starts, $5 = allowlisted lines
  _n=$(find "$2" -name '*.log' 2>/dev/null | wc -l)
  _starts=$(cat "$2"/*.log 2>/dev/null | grep -c '\[peertube#backend\] started (pid' || true)
  _missing=0
  for _f in "$2"/*.log; do
    [ -f "$_f" ] || continue
    grep -q '\[peertube#backend\] started (pid' "$_f" || { echo "      no backend start in $_f"; _missing=$((_missing + 1)); }
  done
  if [ "$_n" -eq "$3" ] && [ "$_starts" -eq "$4" ] && [ "$_missing" = 0 ]; then
    pass "$1: $_n app session logs, $_starts backend starts, each log with its backend's start line"
  else
    fail "$1: expected $3 session logs and $4 backend starts, found $_n and $_starts ($_missing log(s) without a start)"
  fi
  # Every backend start listened at once with its front door (src/backend/front-door.ts), and no page load met a
  # backend that was not listening (the runtime's "Failed to fetch" page).
  _sp=$(cat "$2"/*.log 2>/dev/null | grep -c '\[peertube#backend\] \[peertube\] front door listening' || true)
  _ff=$(cat "$2"/*.log 2>/dev/null | grep -v 'peertube#backend' | grep -c 'Failed to fetch' || true)
  if [ "$_sp" -eq "$_starts" ] && [ "$_ff" = 0 ]; then
    pass "$1: the front door listened at each of the $_sp backend starts; no \"Failed to fetch\""
  else
    fail "$1: front door listened $_sp times for $_starts backend starts; $_ff \"Failed to fetch\" line(s)"
  fi
  _hits=$(bad_lines "$2" '[Uu]nhandled|[Uu]ncaught|Error:')
  _allowed=$(cat "$2"/*.log 2>/dev/null | grep 'peertube#backend' | grep -cE "$allowed" || true)
  _files=$(grep -lE "$allowed" "$2"/*.log 2>/dev/null | wc -l)
  if [ -z "$_hits" ] && [ "$_allowed" -eq "$5" ] && [ "$_files" -le 1 ]; then
    pass "$1: no unhandled/uncaught/Error: line in the backend logs ($_allowed allowlisted corrupt-upload lines, expected $5, in $_files session)"
  else
    fail "$1: backend error lines: $_allowed allowlisted (expected $5, in $_files session(s)), others:"
    echo "$_hits" | cut -c1-300 | head -n 20
  fi
  _w=$(grep -h 'peertube#backend' "$2"/*.log 2>/dev/null | grep -E '[0-9] error: ' | grep -Ev "$winston_allowed" || true)
  _wc=$(grep -h 'peertube#backend' "$2"/*.log 2>/dev/null | grep -E '[0-9] error: ' | grep -v 'SMTP server' | wc -l)
  _wf=$(grep -lE '[0-9] error: (Invalid input file|Error in ffmpeg)' "$2"/*.log 2>/dev/null | wc -l)
  if [ -z "$_w" ] && [ "$_wc" -eq "$5" ] && [ "$_wf" -le 1 ]; then
    pass "$1: PeerTube logged no error: line besides the SMTP notice and the $5 corrupt-upload ones"
  else
    fail "$1: PeerTube error: lines ($_wc besides SMTP, expected $5, in $_wf session(s)):"
    echo "$_w" | cut -c1-300 | head -n 20
  fi
}

# Uncaught errors ("page error"), unhandled rejections of the pages, and errors Angular's ErrorHandler logged (a failed
# navigation, e.g. a lazy route whose module did not load: "E acde js: ERROR …").
page_errors() { # $1 = logs dir
  if [ -d "$1" ]; then
    grep -h -E 'page error|[Uu]nhandled rejection|E acde js: ERROR' "$1"/*.log 2>/dev/null | grep -v 'peertube#backend' || true
  fi
}

# Every acdev session of this project (the test's own included) watches the project's files and rebuilds its shared
# build (~/.cache/acdev/dev/<project>-<hash>/) on any change, even of a note such as .superpowers/…/progress.md, and a
# second `acdev dev` / `acdev test` of the project rebuilds it when it starts. A rebuild under a running app breaks it
# (its page cannot load its lazy modules: "… is not a local file"; PostgreSQL loses files of its share/ directory).
# That is not the app failing: the run is invalid, and says so. Do not edit the project while the script runs.
rebuilt_under_us() { # $1 = logs dir
  if [ -d "$1" ]; then grep -h -E 'acdev: rebuilt|failed to build|build failed: ENOTEMPTY' "$1"/*.log 2>/dev/null || true; fi
}
check_alone() { # $1 = label, $2 = logs dir
  _r=$(rebuilt_under_us "$2")
  if [ -z "$_r" ]; then pass "$1: the build stayed the same during the run (no file changed, no other acdev session of the project)"
  else
    fail "$1: the project's build was rebuilt during the run (a file of the project changed, or another acdev session" \
      "of it started): the run is invalid; run it again without touching the project:"
    echo "$_r" | cut -c1-200 | head -n 5
  fi
}

# Other acdev processes of this project (an `acdev dev` or `acdev test` started from it): refused at the start. An
# acdev process is one with an argument that is the acdev launcher (…/acdev) or its CLI (…/lib/acdev/dist/cli.js); a
# shell whose command line merely mentions acdev is not one.
project_acdev() {
  for p in /proc/[0-9]*; do
    [ "${p#/proc/}" = "$$" ] && continue
    is_acdev=$({ tr '\0' '\n' < "$p/cmdline"; } 2>/dev/null | grep -cE '(^|/)acdev$|/lib/acdev/dist/cli\.js$' || true)
    [ "${is_acdev:-0}" -gt 0 ] || continue
    cwd=$(readlink "$p/cwd" 2>/dev/null || true)
    case "$cwd" in
      "$root" | "$root"/*) echo "${p#/proc/} $({ tr '\0' ' ' < "$p/cmdline"; } 2>/dev/null)" | cut -c1-200 ;;
    esac
  done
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

busy=$(project_acdev)
if [ -n "$busy" ]; then
  echo "quality-check: another acdev session of this project is running; stop it first (all sessions of a project share"
  echo "one build, which a second session rebuilds under the first):"
  echo "$busy"
  exit 2
fi

# One test file at a time (--workers 1): two files at once both build the project's shared acdev build when their first
# sessions start and race on it (EEXIST / ENOTEMPTY in ~/.cache/acdev/dev/<project>.next), and run two PeerTube stacks.
for n in 1 2; do
  t0=$(date +%s)
  dir="$out/pass$n"
  rm -rf "$dir"
  mkdir -p "$dir"
  if PEERTUBE_E2E_HOME="$home" PEERTUBE_E2E_LOGS="$dir/logs" PEERTUBE_E2E_EVIDENCE="$dir/evidence" \
    acdev test e2e/ --workers 1 --timeout 300000 > "$dir/test.log" 2>&1 && all_passed "$dir/test.log"; then
    pass "pass $n: $(summary "$dir/test.log") ($(($(date +%s) - t0)) s)"
  else
    fail "pass $n: acdev test e2e/ failed: $(summary "$dir/test.log"); see $dir/test.log"
  fi
  grep -E '^(setup page shown|"E2E video|played to|embed page|truncated upload|navigator.language)' "$dir/test.log" | sed 's/^/      /' || true
  # e2e/core.e2e.ts: 7 tests, one of them ("posts a comment that survives restart") with two sessions: 8 sessions,
  # 8 backend starts. e2e/actions.e2e.ts: 3 tests, one session each, the last with two backend starts (it closes the
  # window, and an action starts the app again): 3 sessions, 4 backend starts.
  sessions=$(find "$dir/logs" -name '*.log' 2>/dev/null | wc -l)
  check_logs "pass $n" "$dir/logs" 11 12 2
  check_alone "pass $n" "$dir/logs"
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
# Three sessions (create; reopen, close the last window and open it again: two backend starts; the large upload).
check_logs stability "$dir/logs" 3 4 0
check_alone stability "$dir/logs"
hits=$(page_errors "$dir/logs")
if [ -z "$hits" ]; then pass "stability: no page error"
else fail "stability: page errors:"; echo "$hits" | cut -c1-300 | head -n 20; fi

sleep 4
hits=$(leftovers)
if [ -z "$hits" ]; then pass "no process of this run's data directories left"
else fail "processes left:"; echo "$hits"; fi

if [ "${QUALITY_KEEP:-0}" != 1 ]; then rm -rf "$home"; fi

if [ $fails = 0 ]; then echo "quality-check: PASS"; else echo "quality-check: FAIL ($fails)"; exit 1; fi
