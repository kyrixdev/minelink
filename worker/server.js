// MineLink worker: opens a real browser on discord.com and exposes it to the MineLink
// console over http://127.0.0.1 only. Every call needs the worker token, and browsers may
// only call it from the console's own origin.
//
// With MINELINK_CONSOLE=1 (what "Start MineLink.cmd" sets) it also serves the console on
// http://localhost:5173 and opens it, so one double-click starts everything.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { exec } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PlaywrightDriver } from './driver.js';

const PORT = Number(process.env.MINELINK_PORT || 5174);
const CONSOLE_PORT = Number(process.env.MINELINK_CONSOLE_PORT || 5173);
const SERVE_CONSOLE = process.env.MINELINK_CONSOLE === '1';
const ORIGINS = (process.env.MINELINK_ORIGINS || `http://localhost:${CONSOLE_PORT},http://127.0.0.1:${CONSOLE_PORT}`).split(',').map((s) => s.trim());
const DATA = process.env.MINELINK_DATA || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), '.local', 'share'), 'MineLink');
const CAP = Math.max(1, Number(process.env.MINELINK_HOURLY_CAP || 5));
const BROWSER = process.env.MINELINK_BROWSER || 'chromium'; // chromium | msedge | chrome
const METHODS = new Set(['status', 'reset', 'screenshot', 'view', 'elements', 'messages', 'resolve', 'click', 'type', 'scroll', 'goto', 'openServer', 'openChannel', 'send', 'staff', 'openDm', 'inviteInfo']);
const QUIET = new Set(['view', 'screenshot', 'resolve', 'status', 'elements', 'messages', 'staff', 'inviteInfo']);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

fs.mkdirSync(DATA, { recursive: true });
const tokenFile = path.join(DATA, 'worker-token');
const secretsFile = path.join(DATA, 'secrets.json');
let TOKEN = '';
try { TOKEN = fs.readFileSync(tokenFile, 'utf8').trim(); } catch { /* first run */ }
if (!TOKEN) { TOKEN = crypto.randomBytes(18).toString('base64url'); fs.writeFileSync(tokenFile, TOKEN); }

// MINELINK_FIXTURE=1 serves fake Discord pages (rehearsal / testing; nothing reaches Discord).
const FIXTURE = process.env.MINELINK_FIXTURE === '1' ? (await import('./fixture.js')).fixture : null;
const driver = new PlaywrightDriver({
  dataDir: FIXTURE ? path.join(DATA, 'fixture') : DATA,
  browser: BROWSER, hourlyCap: CAP, fixture: FIXTURE,
  headless: process.env.MINELINK_HEADLESS === '1',
});
try {
  await driver.open();
} catch (e) {
  console.error(`\nCould not start a browser: ${e.message.split('\n')[0]}`);
  console.error('Install Microsoft Edge or Google Chrome, or run "npm run setup" in the worker folder to download Chromium.');
  process.exit(1);
}
driver.onClose(() => { console.log('Browser closed. Worker stopping.'); process.exit(0); });

// One call at a time: no parallel actions on Discord.
let chain = Promise.resolve();
const serial = (fn) => { const run = chain.then(fn, fn); chain = run.catch(() => {}); return run; };

const tokenOk = (got) => {
  const a = Buffer.from(String(got || '')), b = Buffer.from(TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

function reply(res, status, body, origin) {
  const headers = { 'content-type': 'application/json', 'cache-control': 'no-store' };
  if (origin && ORIGINS.includes(origin)) {
    Object.assign(headers, {
      'access-control-allow-origin': origin,
      'access-control-allow-headers': 'content-type, x-minelink-token',
      'access-control-allow-methods': 'GET, POST, PUT, OPTIONS',
      'access-control-allow-private-network': 'true',
      vary: 'origin',
    });
  }
  res.writeHead(status, headers);
  res.end(body === null ? '' : JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > 64 * 1024) { req.destroy(); reject(new Error('Too large')); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(new Error('Bad JSON')); } });
  });
}

const readSecrets = () => { try { return JSON.parse(fs.readFileSync(secretsFile, 'utf8')); } catch { return {}; } };

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin;
  if (origin && !ORIGINS.includes(origin)) return reply(res, 403, { ok: false, error: `Origin ${origin} not allowed` });
  if (req.method === 'OPTIONS') return reply(res, 204, null, origin);

  // Pairing: the console page (and only a page on the console's own address) gets the token
  // without anyone copying it. Other local programs could read the token file anyway.
  if (req.method === 'GET' && req.url === '/pair') {
    if (!origin) return reply(res, 403, { ok: false, error: 'Pairing is only for the MineLink console page' });
    return reply(res, 200, { ok: true, token: TOKEN, fixture: !!FIXTURE, browser: driver.browserUsed }, origin);
  }

  if (!tokenOk(req.headers['x-minelink-token'])) return reply(res, 401, { ok: false, error: 'Wrong or missing worker token. Copy it from the worker console.' }, origin);

  // API keys kept in a local file next to the browser profile, not in the browser's storage.
  if (req.url === '/secrets') {
    if (req.method === 'GET') return reply(res, 200, { ok: true, result: readSecrets() }, origin);
    if (req.method === 'PUT') {
      try {
        const body = await readBody(req);
        const keep = {};
        for (const k of ['geminiKey', 'cloudKey']) if (typeof body[k] === 'string') keep[k] = body[k].slice(0, 300);
        fs.writeFileSync(secretsFile, JSON.stringify({ ...readSecrets(), ...keep }), { mode: 0o600 });
        return reply(res, 200, { ok: true, result: true }, origin);
      } catch (e) { return reply(res, 400, { ok: false, error: e.message }, origin); }
    }
  }

  if (req.method !== 'POST' || req.url !== '/rpc') return reply(res, 404, { ok: false, error: 'Not found' }, origin);
  let msg;
  try { msg = await readBody(req); } catch (e) { return reply(res, 400, { ok: false, error: e.message }, origin); }
  const { method, args = {} } = msg || {};
  if (!METHODS.has(method)) return reply(res, 400, { ok: false, error: `Unknown method ${method}` }, origin);
  try {
    const result = await serial(() => driver[method](args));
    if (method === 'send') console.log(`[${new Date().toLocaleTimeString()}] send -> ${result.ok ? 'sent' : 'refused: ' + result.error}`);
    else if (method === 'openDm') console.log(`[${new Date().toLocaleTimeString()}] openDm ${args.member || args.dmChannelId} -> ${result.ok ? 'opened' : 'refused: ' + result.error}`);
    else if (!QUIET.has(method)) console.log(`[${new Date().toLocaleTimeString()}] ${method} -> ${typeof result === 'string' ? result : 'ok'}`);
    reply(res, 200, { ok: true, result }, origin);
  } catch (e) {
    console.error(`[${new Date().toLocaleTimeString()}] ${method} failed: ${e.message}`);
    reply(res, 500, { ok: false, error: e.message.split('\n')[0] }, origin);
  }
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') console.error(`\nPort ${PORT} is already in use: another MineLink worker is probably running. Close it first.`);
  else console.error(e.message);
  process.exit(1);
});

// ---------- the console's files (only with MINELINK_CONSOLE=1) ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.md': 'text/markdown; charset=utf-8' };
function serveConsole() {
  return new Promise((resolve) => {
    const web = http.createServer((req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
      let rel = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      if (rel === '/') rel = '/index.html';
      const file = path.resolve(ROOT, '.' + rel);
      const inside = file.startsWith(ROOT + path.sep);
      const blocked = path.relative(ROOT, file).split(/[\\/]/).some((seg) => /^(worker|node_modules|\.git|\.claude)$/i.test(seg));
      if (!inside || blocked || !MIME[path.extname(file)] || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); return res.end('Not found'); }
      res.writeHead(200, { 'content-type': MIME[path.extname(file)], 'cache-control': 'no-cache' });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(file).pipe(res);
    });
    web.on('error', (e) => {
      if (e.code === 'EADDRINUSE') { console.log(`Console port ${CONSOLE_PORT} is already in use; using the console that is already running there.`); resolve(true); }
      else { console.error(`Console server: ${e.message}`); resolve(false); }
    });
    web.listen(CONSOLE_PORT, '127.0.0.1', () => resolve(true));
  });
}

function openInBrowser(url) {
  const cmd = process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
  exec(cmd, (err) => { if (err) console.log(`Open ${url} in your browser.`); });
}

server.listen(PORT, '127.0.0.1', async () => {
  const consoleUp = SERVE_CONSOLE ? await serveConsole() : false;
  const consoleUrl = `http://localhost:${CONSOLE_PORT}/?worker=1${PORT !== 5174 ? `&api=${PORT}` : ''}`;
  console.log(`
MineLink worker running on http://127.0.0.1:${PORT}
  Browser         : ${driver.browserUsed}${driver.browserUsed !== BROWSER ? ` (${BROWSER} was not installed)` : ''}
  Browser profile : ${driver.profileDir}
  Worker token    : ${TOKEN}
  Allowed origins : ${ORIGINS.join(', ')}
  Hourly send cap : ${CAP} (worker-side, on top of the console's cap)${FIXTURE ? '\n  MODE            : FIXTURE (fake Discord pages, nothing is sent anywhere)' : ''}${consoleUp ? `\n  Console         : ${consoleUrl}` : ''}

1. Log into Discord yourself in the browser window that just opened (first run only).
2. ${consoleUp ? 'The console opens by itself and pairs with this worker.' : 'In the MineLink console: Settings > Hands > Playwright worker, paste the token, Test connection.'}
Close the browser window or press Ctrl+C to stop.
`);
  if (consoleUp && process.env.MINELINK_NO_OPEN !== '1') openInBrowser(consoleUrl);
});
