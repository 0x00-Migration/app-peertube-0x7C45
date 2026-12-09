#!/bin/sh
# Copy PeerTube's web client into vendor/web/client/, the app's public files (acde.config.jsonc "public":
# "vendor/web"). Run by the root package.json "postinstall", after client-release.sh.
#
# The page runtime loads ES modules (the client's <script type="module"> and modulepreload chunks under
# /client/<locale>/) only from the app's own files, never from the backend. So /client/* must be files in the
# package: the same paths PeerTube serves them under. Paths that are no file there (/, /api/*, /static/*,
# /client/locales/*, /manifest.webmanifest) still go to the backend. index.html stays out: PeerTube renders it
# (meta tags, customizations, language) from upstream/client/dist, which the backend ships.
#
# The page runtime also ignores <base href="/client/<locale>/">: the relative src/href of index.html's scripts,
# modulepreloads and stylesheets would resolve against / (and miss). They are made absolute
# (src="main-X.js" -> src="/client/en-US/main-X.js") in upstream/client/dist/<locale>/index.html, which PeerTube
# serves; done in place, every run, and a no-op once done. The same for the url("./media/…") of the fonts in the
# inlined critical CSS (without it, every page below / asked for /w/media/… and got 404 fonts).
#
# Hard links when the file system allows them (same files, no extra disk), a copy otherwise. The client's stamp is
# copied along; when it matches, nothing is done.
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
src="$root/upstream/client/dist"
dst="$root/vendor/web/client"

[ -f "$src/.dopame-stamp" ] || { echo "web-public: ERROR: $src is missing (run scripts/client-release.sh)" >&2; exit 1; }

for loc in en-US zh-Hans-CN; do
  f="$src/$loc/index.html"
  sed -E -e 's#(<(script|link)[^>]* (src|href)=")([A-Za-z0-9_.-]+\.(js|css)")#\1/client/'"$loc"'/\4#g' \
    -e 's#url\("\./media/#url("/client/'"$loc"'/media/#g' "$f" > "$f.tmp"
  if cmp -s "$f" "$f.tmp"; then rm -f "$f.tmp"; else mv "$f.tmp" "$f"; echo "web-public: absolute script/style/font URLs in $loc/index.html"; fi
  if grep -Eq '<(script|link)[^>]* (src|href)="[A-Za-z0-9_.-]+\.(js|css)"|url\("\./' "$f"; then
    echo "web-public: ERROR: relative script/style/font URLs left in $f" >&2; exit 1
  fi
done
if [ -f "$dst/.dopame-stamp" ] && cmp -s "$src/.dopame-stamp" "$dst/.dopame-stamp"; then
  echo "web-public: up to date"
  exit 0
fi

rm -rf "$dst" "$dst.tmp"
mkdir -p "$dst.tmp"
for d in en-US zh-Hans-CN assets standalone; do
  cp -al "$src/$d" "$dst.tmp/$d" 2>/dev/null || cp -a "$src/$d" "$dst.tmp/$d"
done
rm -f "$dst.tmp/en-US/index.html" "$dst.tmp/zh-Hans-CN/index.html"
cp "$src/.dopame-stamp" "$dst.tmp/.dopame-stamp"
mv "$dst.tmp" "$dst"
echo "web-public: $(du -sh "$dst" | cut -f1) in vendor/web/client"
