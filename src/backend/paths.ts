// Where things are at run time.
//
// The same code runs in two layouts:
//   project:  <project>/src/backend/paths.ts      upstream at <project>/upstream        (two levels up)
//   package:  <package>/backend/src/server.js     upstream at <package>/backend/upstream (one level up; acdev bundles
//             every module into server.js and copies backend.files to the same relative paths under backend/)
// so upstreamRoot() takes the first of the two that holds upstream's package.json, and every other shipped file
// (vendor/, node_modules/@embedded-postgres, src/client-fixes) is found next to it, at its project-relative path.
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// The directory of this code (import.meta.url rather than Bun's import.meta.dir: the runtime may also use Node.js).
const here = dirname(fileURLToPath(import.meta.url));

export function upstreamRoot(): string {
  const candidates = [resolve(here, '..', 'upstream'), resolve(here, '..', '..', 'upstream')];
  return candidates.find(dir => existsSync(join(dir, 'package.json'))) ?? candidates[0];
}

// The project directory, or the package's backend/ directory: what backend.files paths are relative to.
export function appRoot(): string {
  return dirname(upstreamRoot());
}

// The app's data directory: the runtime sets ACDE_APP_DATA and also makes it the working directory.
export function dataDir(): string {
  return process.env.ACDE_APP_DATA ?? process.cwd();
}

// The runtime's per-start socket directory (removed when the backend stops). Without it (a backend started by hand)
// the sockets go into the data directory.
export function socketDir(): string {
  return process.env.ACDE_APP_SOCKETS ?? join(dataDir(), 'sockets');
}

// PostgreSQL 18 from @embedded-postgres/linux-x64 (initdb, postgres, pg_ctl).
export function pgBinDir(): string {
  return join(appRoot(), 'node_modules', '@embedded-postgres', 'linux-x64', 'native', 'bin');
}

// Valkey built by scripts/valkey.sh.
export function valkeyBin(): string {
  return join(appRoot(), 'vendor', 'valkey', 'bin', 'valkey-server');
}

// Static ffmpeg 7.0.2 downloaded by scripts/ffmpeg.sh.
export function ffmpegBin(): string {
  return join(appRoot(), 'vendor', 'ffmpeg', 'bin', 'ffmpeg');
}

export function ffprobeBin(): string {
  return join(appRoot(), 'vendor', 'ffmpeg', 'bin', 'ffprobe');
}

// JS and CSS injected into every PeerTube page (instance.customizations), see src/backend/config.ts.
export function clientFixesDir(): string {
  return join(appRoot(), 'src', 'client-fixes');
}
