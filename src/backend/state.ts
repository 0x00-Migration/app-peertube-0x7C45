// State kept in the app's data directory, state.json (0600):
//   secret            PeerTube's secrets.peertube (generated once; changing it would log everyone out)
//   adminPasswordSet  the root account exists with the password the user chose on the setup page
// The password itself is never stored here: PeerTube keeps only its bcrypt hash.
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface State {
  secret: string;
  adminPasswordSet: boolean;
}

function writeJson(file: string, value: unknown) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

export function loadState(dir: string): State {
  const file = join(dir, 'state.json');
  let stored: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      const v = JSON.parse(readFileSync(file, 'utf8'));
      if (v && typeof v === 'object' && !Array.isArray(v)) stored = v;
      else throw new Error('not an object');
    } catch {
      const aside = `${file}.corrupt-${Date.now()}`;
      renameSync(file, aside);
      console.error(`[peertube] ${file} was unreadable; moved to ${aside}`);
    }
  }
  const state: State = {
    secret: typeof stored.secret === 'string' && /^[0-9a-f]{64}$/.test(stored.secret)
      ? stored.secret : randomBytes(32).toString('hex'),
    adminPasswordSet: stored.adminPasswordSet === true,
  };
  if (state.secret !== stored.secret || state.adminPasswordSet !== stored.adminPasswordSet) saveState(dir, state);
  return state;
}

export function saveState(dir: string, state: State): void {
  writeJson(join(dir, 'state.json'), state);
}
