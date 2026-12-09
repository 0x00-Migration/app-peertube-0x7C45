# Bundled third-party software

Besides PeerTube itself (AGPL-3.0, see `LICENSE`; the corresponding source of the modified version is this
repository: https://github.com/0x00-Migration/app-peertube-0x7C45), the Dopame OS package of this app contains the
programs below. This file, `LICENSE`, the folder `licenses/` and the embedded-postgres `LICENSE.md` are shipped in the
package (`acde.config.jsonc`, `backend.files`).

## FFmpeg 7.0.2 (static build)

- Shipped: `vendor/ffmpeg/bin/ffmpeg` and `vendor/ffmpeg/bin/ffprobe`, unmodified. PeerTube runs them to probe,
  transcode and make thumbnails of uploads.
- Where from: the static Linux x86_64 build `ffmpeg-7.0.2-amd64-static.tar.xz` by John Van Sickle
  (https://johnvansickle.com/ffmpeg/), as republished in release `b6.1.1` of https://github.com/eugeneware/ffmpeg-static
  (the binaries the npm packages `ffmpeg-static@5.3.0` / `@derhuerst/ffprobe-static@5.3.0` download).
  `scripts/ffmpeg.sh` downloads and checks:
  - https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1/ffmpeg-linux-x64.gz,
    sha256 `bfe8a8fc511530457b528c48d77b5737527b504a3797a9bc4866aeca69c2dffa`
  - https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1/ffprobe-linux-x64.gz,
    sha256 `25d9b6ccb05e3d9de9e04e31e2506d8dd7f9f0418981965ac6df12e8d3afd067`
- Licence: **GNU GPL version 3** (built with `--enable-gpl --enable-version3`; it statically links x264, x265, libvpx,
  libaom, dav1d, GnuTLS and others, see `ffmpeg -version`). Full text: `licenses/ffmpeg-GPL-3.0.txt` (the release's
  `linux-x64.LICENSE`, sha256 `8ceb4b9ee5adedde47b31e975c1d90c73ad27b6b165a1dcd80c7c545eb65b903`). The build's own notes
  with the version of every linked library: `licenses/ffmpeg-build-README.txt` (the release's `linux-x64.README`).
- Source: FFmpeg 7.0.2, https://ffmpeg.org/releases/ffmpeg-7.0.2.tar.xz; the build and its libraries are described at
  https://johnvansickle.com/ffmpeg/ and in `licenses/ffmpeg-build-README.txt`. This repository does not host a copy of
  the source of FFmpeg and of every statically linked library; it makes the written offer below instead.
- Configuration, exactly as `ffmpeg -version` (and `ffprobe -version`) of the shipped binaries prints it:

  ```
  ffmpeg version 7.0.2-static https://johnvansickle.com/ffmpeg/  Copyright (c) 2000-2024 the FFmpeg developers
  built with gcc 8 (Debian 8.3.0-6)
  configuration: --enable-gpl --enable-version3 --enable-static --disable-debug --disable-ffplay --disable-indev=sndio --disable-outdev=sndio --cc=gcc --enable-fontconfig --enable-frei0r --enable-gnutls --enable-gmp --enable-libgme --enable-gray --enable-libaom --enable-libfribidi --enable-libass --enable-libvmaf --enable-libfreetype --enable-libmp3lame --enable-libopencore-amrnb --enable-libopencore-amrwb --enable-libopenjpeg --enable-librubberband --enable-libsoxr --enable-libspeex --enable-libsrt --enable-libvorbis --enable-libopus --enable-libtheora --enable-libvidstab --enable-libvo-amrwbenc --enable-libvpx --enable-libwebp --enable-libx264 --enable-libx265 --enable-libxml2 --enable-libdav1d --enable-libxvid --enable-libzvbi --enable-libzimg
  ```

- Statically linked libraries and tools, with the versions the build's notes (`licenses/ffmpeg-build-README.txt`,
  build `ffmpeg-7.0.2-amd64-static.tar.xz`) state:

  | Library | Version | Library | Version |
  |---|---|---|---|
  | libaom | 3.2.0-393-g402e264b94 | libfreetype | 2.9.1-3+deb10u1 |
  | libass | 0.17.3 | libharfbuzz | 3.1.1 |
  | libgme | 0.6.3 | libopenjpeg | 2.4.0 |
  | libsrt | 1.4.4 | libalsa | 1.2.4 |
  | libvpx | 1.11.0-30-g888bafc78 | libsoxr | 0.1.3 |
  | libvmaf | 2.3.0 | libopus | 1.3.1 |
  | libx264 | 0.164.3191 | libspeex | 1.2 |
  | libx265 | 3.5+1-f0c1022b6 | libvorbis | 1.3.7 |
  | libxvid | 1.3.7 | libmp3lame | 3.100 |
  | libwebp | 0.6.1 | librubberband | 1.8.2 |
  | libzimg | 3.0.3 | libvo-amrwbenc | 0.1.3-1+b1 |
  | libzvbi | 0.2.36 | libopencore-amrnb | 0.1.3-2.1+b2 |
  | libdav1d | 1.4.2 | libopencore-amrwb | 0.1.3-2.1+b2 |
  | libgnutls | 3.7.2 | libtheora | 1.2.0alpha1+git |
  | libfrei0r | 1.6.1-2 | libvidstab | 1.20 |

  Built with gcc 8.3.0, yasm 1.3.0.36.ge2569, nasm 2.15.05. The configuration also enables fontconfig, GMP, FriBidi and
  libxml2, and the build links glibc statically; the build's notes do not state their versions (the toolchain and the
  `+deb10u1` FreeType suggest Debian 10 "buster" packages).

### Written offer for the source of the bundled FFmpeg (GNU GPL version 3, section 6(b))

For at least three years from 9 December 2026, and for as long as this repository distributes the package containing
these binaries, the maintainers of this repository offer to give anyone who possesses the object code (the
`ffmpeg` and `ffprobe` above, as shipped in the Dopame OS package of this app or produced by its `bun install`) a copy
of the Corresponding Source of that object code: the source of FFmpeg 7.0.2 and of every library listed above at the
listed versions, together with the configuration above, either on a durable physical medium customarily used for
software interchange, for a price no more than the reasonable cost of physically performing this conveying, or by
download from a network server at no charge.

To ask for it, open an issue in this repository's GitHub issue tracker,
https://github.com/0x00-Migration/app-peertube-0x7C45/issues, addressed to the maintainers of this repository,
naming the package version (the commit) you have.

## Valkey 9.0.8

- Shipped: `vendor/valkey/bin/valkey-server`, built from source by `scripts/valkey.sh` (stripped, unmodified source).
- Source: https://codeload.github.com/valkey-io/valkey/tar.gz/refs/tags/9.0.8,
  sha256 `bd14f6fb0ee8d5c0e7e78073ef9cb24168bddebbe1b0fbf057e1b8d4f342b585` (checked by the build);
  built with `make BUILD_TLS=no USE_SYSTEMD=no`.
- Licence: BSD-3-Clause (Copyright (c) 2024-present, Valkey contributors; Copyright (c) 2006-2020, Redis Ltd.); full
  text: `licenses/valkey-COPYING` (the `COPYING` of that tarball). The binary also contains code Valkey vendors in
  `deps/` (jemalloc, Lua, hiredis, linenoise, hdr_histogram, fpconv), under their own permissive licences in the Valkey
  source tree.

## PostgreSQL 18.7

- Shipped: `node_modules/@embedded-postgres/linux-x64/native/` (`bin/`, `lib/`, `share/`), the prebuilt binaries of
  the npm package `@embedded-postgres/linux-x64@18.7.0-beta.19`
  (https://github.com/leinelissen/embedded-postgres, MIT, Copyright (c) 2022 Lei Nelissen; its `LICENSE.md` is shipped
  next to `native/`), which are based on zonky's embedded-postgres-binaries
  (https://github.com/zonkyio/embedded-postgres-binaries). Not modified.
- PostgreSQL source: https://www.postgresql.org/ftp/source/v18.7/
- Licence: the PostgreSQL Licence (https://www.postgresql.org/about/licence/):

> PostgreSQL Database Management System
> (also known as Postgres, formerly known as Postgres95)
>
> Portions Copyright (c) 1996-2026, The PostgreSQL Global Development Group
>
> Portions Copyright (c) 1994, The Regents of the University of California
>
> Permission to use, copy, modify, and distribute this software and its documentation for any purpose, without fee,
> and without a written agreement is hereby granted, provided that the above copyright notice and this paragraph and
> the following two paragraphs appear in all copies.
>
> IN NO EVENT SHALL THE UNIVERSITY OF CALIFORNIA BE LIABLE TO ANY PARTY FOR DIRECT, INDIRECT, SPECIAL, INCIDENTAL, OR
> CONSEQUENTIAL DAMAGES, INCLUDING LOST PROFITS, ARISING OUT OF THE USE OF THIS SOFTWARE AND ITS DOCUMENTATION, EVEN IF
> THE UNIVERSITY OF CALIFORNIA HAS BEEN ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
>
> THE UNIVERSITY OF CALIFORNIA SPECIFICALLY DISCLAIMS ANY WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
> WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE. THE SOFTWARE PROVIDED HEREUNDER IS ON AN "AS IS"
> BASIS, AND THE UNIVERSITY OF CALIFORNIA HAS NO OBLIGATIONS TO PROVIDE MAINTENANCE, SUPPORT, UPDATES, ENHANCEMENTS, OR
> MODIFICATIONS.

- Libraries shipped with it in `native/lib` (as built by the binaries' maintainers; their licences, see each project):
  OpenSSL 1.1 `libssl`/`libcrypto` (OpenSSL License and SSLeay License, https://www.openssl.org/source/license-openssl-ssleay.txt;
  "This product includes software developed by the OpenSSL Project for use in the OpenSSL Toolkit
  (http://www.openssl.org/)" and "This product includes cryptographic software written by Eric Young
  (eay@cryptsoft.com)"), ICU 60 (Unicode/ICU License, https://github.com/unicode-org/icu/blob/main/LICENSE),
  libxml2 and libxslt (MIT), liblzma (public domain), OSSP uuid (MIT-style), zlib (zlib License).

## PeerTube's web client

`vendor/web/client/` and `upstream/client/dist/` hold files of PeerTube's official release tarball
https://github.com/Chocobozzz/PeerTube/releases/download/v8.3.2/peertube-v8.3.2.tar.xz
(sha256 `93103439e1c348cfdc6ce493843a9be4e2605c3a0607d2ecdac35ca88464ac13`, `scripts/client-release.sh`), the client
built by PeerTube from the same v8.3.2 source as `upstream/` (AGPL-3.0). Changed here: script, style and font URLs made
absolute (`scripts/web-public.sh`) and the page fixes of `src/client-fixes/head/` inlined into `index.html`
(`scripts/head-fixes.ts`). Its third-party JavaScript (Angular, video.js and others) is under their own licences, as in
PeerTube's release.

## npm packages from PeerTube's production dependencies

`upstream/node_modules` in the package holds the production dependencies of PeerTube's server (installed from the
lockfile of patch 0001, pruned by `scripts/build-upstream.sh`); each package keeps its own `LICENSE` and `package.json`
there. 833 packages (counted in `upstream/node_modules/.bun`): most are MIT, Apache-2.0, ISC or BSD. The ones under other licences:

- `@img/sharp-libvips-linux-x64@1.3.4` (libvips and its bundled image libraries, prebuilt for sharp):
  LGPL-3.0-or-later, source https://github.com/lovell/sharp-libvips (v1.3.4); `sharp@0.35.5` itself is Apache-2.0.
- `ua-parser-js@2.0.10`: AGPL-3.0-or-later (https://github.com/faisalman/ua-parser-js).
- `got-ssrf@3.0.0`: LGPL-3.0 (https://github.com/JaneJeon/got-ssrf).
- `@zone-eu/mailsplit@5.4.15`: MIT OR EUPL-1.1+; `expand-template@2.0.3`: MIT OR WTFPL.
- `argparse@3.0.4`: Python-2.0 (PSF); `make-plural@7.5.0`: Unicode-DFS-2016; `nodemailer` (7.0.13, 9.0.6, 9.1.1):
  MIT-0.
