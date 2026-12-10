// The app's action handlers (src/client-fixes/head/60-actions.js) as an inline <script> for the pages the backend
// itself serves before PeerTube runs: the "starting" page (they wait for PeerTube, then run) and the first-start setup
// page (they answer "not_set_up"). PeerTube's own pages get the same file through scripts/head-fixes.ts.
import actionsJs from '../client-fixes/head/60-actions.js' with { type: 'text' };

export type ActionsMode = 'starting' | 'setup';

export function actionsScript(mode: ActionsMode): string {
  if (/<\/script/i.test(actionsJs)) throw new Error('60-actions.js must not contain "</script"');
  return `<script>window.__dopameActionsMode = ${JSON.stringify(mode)};\n${actionsJs}</script>`;
}
