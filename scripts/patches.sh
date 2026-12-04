#!/bin/sh
# Apply the patches in patches/ to the upstream/ submodule, or undo them.
#
#   scripts/patches.sh apply    apply every patches/*.patch in file-name order (skips ones already applied)
#   scripts/patches.sh check    say for each patch whether it is applied, applies cleanly, or conflicts
#   scripts/patches.sh reset    put upstream/ back to the pinned commit (tracked files only; ignored files such as
#                               node_modules/ are kept)
#
# The submodule commit never changes: patches are applied to the working tree at build time, not committed into
# upstream/.
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
up="$root/upstream"
cmd=${1:-apply}

if [ ! -e "$up/.git" ]; then
  echo "upstream/ is empty: run git submodule update --init" >&2
  exit 1
fi

patches() {
  for p in "$root"/patches/*.patch; do
    [ -e "$p" ] && echo "$p"
  done
}

case "$cmd" in
  apply)
    for p in $(patches); do
      name=$(basename "$p")
      if git -C "$up" apply --reverse --check "$p" 2>/dev/null; then
        echo "already applied  $name"
      else
        git -C "$up" apply --whitespace=nowarn "$p"
        echo "applied          $name"
      fi
    done
    ;;
  check)
    status=0
    for p in $(patches); do
      name=$(basename "$p")
      if git -C "$up" apply --reverse --check "$p" 2>/dev/null; then
        echo "applied          $name"
      elif git -C "$up" apply --check "$p" 2>/dev/null; then
        echo "applies cleanly  $name"
      else
        echo "CONFLICT         $name"
        status=1
      fi
    done
    exit $status
    ;;
  reset)
    git -C "$up" checkout -- .
    git -C "$up" clean -fdq
    echo "upstream/ is back at $(git -C "$up" rev-parse --short HEAD)"
    ;;
  *)
    echo "usage: $0 apply|check|reset" >&2
    exit 2
    ;;
esac
