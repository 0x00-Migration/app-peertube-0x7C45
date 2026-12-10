// The page shown on the first start, before PeerTube runs: the user chooses the password of the `root` administrator.
// Every GET returns it; POST /__setup/password { password } checks the password against PeerTube's rules and, when
// it is valid, answers { ok: true }, closes this server and hands the password to onPassword (which starts PeerTube
// in this process). It listens on `target`: in the app, a private socket behind the front door (front-door.ts). The
// password only travels in memory.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import template from '../setup/index.html' with { type: 'text' };
import { actionsScript } from './actions-script';

// PeerTube's limits: user.password_constraints.min_length (default 8), USERS_CONSTRAINTS_FIELDS.PASSWORD (max 50
// characters, at most 72 bytes: bcrypt's limit).
export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 50;
const PASSWORD_MAX_BYTES = 72;
const MAX_BODY = 4 * 1024;

export type PasswordCheck = { ok: true } | { ok: false; zh: string; en: string };

export function checkPassword(password: unknown): PasswordCheck {
  if (typeof password !== 'string') return { ok: false, zh: '请输入密码。', en: 'Enter a password.' };
  const length = [...password].length;
  if (length < PASSWORD_MIN) {
    return { ok: false, zh: `密码至少 ${PASSWORD_MIN} 个字符。`, en: `The password needs at least ${PASSWORD_MIN} characters.` };
  }
  if (length > PASSWORD_MAX || Buffer.byteLength(password, 'utf8') > PASSWORD_MAX_BYTES) {
    return { ok: false, zh: `密码太长（最多 ${PASSWORD_MAX} 个字符、${PASSWORD_MAX_BYTES} 字节）。`,
      en: `The password is too long (at most ${PASSWORD_MAX} characters, ${PASSWORD_MAX_BYTES} bytes).` };
  }
  if (password.trim() !== password) {
    return { ok: false, zh: '密码不能以空格开头或结尾。', en: 'The password cannot start or end with a space.' };
  }
  return { ok: true };
}

export function renderSetup(): string {
  // The app's actions answer "not_set_up" here (get_status: state "setup"), at once instead of no handler at all.
  return template.replaceAll('{{MIN}}', String(PASSWORD_MIN)).replaceAll('{{MAX}}', String(PASSWORD_MAX))
    .replace('{{ACTIONS}}', () => actionsScript('setup'));
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', chunk => {
      body += chunk;
      if (body.length > MAX_BODY) reject(new Error('body too large'));
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

function send(res: ServerResponse, status: number, type: string, body: string) {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(body);
}

const json = (res: ServerResponse, status: number, value: unknown) => send(res, status, 'application/json', JSON.stringify(value));

export function serveSetup(target: number | string, onPassword: (password: string) => void | Promise<void>): Server {
  let accepted = false;
  const server = createServer(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://local').pathname;
    if (req.method === 'POST' && path === '/__setup/password') {
      if (accepted) return json(res, 200, { ok: true });
      let password: unknown;
      try {
        password = JSON.parse(await readBody(req))?.password;
      } catch {
        return json(res, 400, { ok: false, zh: '请求无效。', en: 'Invalid request.' });
      }
      const check = checkPassword(password);
      if (!check.ok) return json(res, 200, check);
      accepted = true;
      res.setHeader('connection', 'close');
      res.on('finish', () => setTimeout(() => {
        server.close(() => {
          console.log('[peertube] administrator password chosen; setup page closed, starting PeerTube');
          void onPassword(password as string);
        });
        server.closeAllConnections?.(); // keep-alive connections from the page would hold the close forever
      }, 50));
      return json(res, 200, { ok: true });
    }
    // The page polls /api/v1/config after submitting. While this server hands over to PeerTube: 503, "not yet". From a
    // setup page that has accepted nothing (the backend restarted because PeerTube's first boot failed): 409 with
    // setup: true, and the page shows the form again.
    if (path.startsWith('/api/')) return accepted ? json(res, 503, { error: 'starting' }) : json(res, 409, { setup: true });
    if (req.method === 'GET' || req.method === 'HEAD') return send(res, 200, 'text/html; charset=utf-8', renderSetup());
    send(res, 405, 'text/plain', 'method not allowed');
  });
  server.listen(target, () => console.log('[peertube] no administrator yet; serving the setup page'));
  return server;
}
