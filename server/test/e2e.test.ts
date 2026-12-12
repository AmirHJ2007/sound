// End-to-end: encode.py -> WAV -> headless Chrome's fake microphone -> index.html (served by the real server)
// -> POST /api/redeem -> stamp in SQLite -> UI.   Needs Chrome/Chromium (set CHROME=...) and python3 with numpy.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { createCafe, openDb } from '../src/db.ts';
import { REPO_ROOT } from '../src/config.ts';

const KEY = Buffer.from('key-cafe-0001-!!', 'ascii');
const COUNTER = 70_042;                 // > 65536, so the UI must show the server's rebuilt counter, not the low 16 bits
const CHROME = process.env.CHROME || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
].find(p => fs.existsSync(p));

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'loyalty-e2e-'));
const dbPath = path.join(tmp, 'loyalty.db');
const wav = path.join(tmp, 'code.wav');
let server: ChildProcess | null = null;
let base = '';

before(async () => {
  const db = openDb(dbPath);
  createCafe(db, 'کافه تست', { id: 1, key: KEY });
  db.exec(`UPDATE cafes SET last_counter = ${COUNTER - 5} WHERE id = 1`);    // the device has been in use for a while
  db.close();
  // 6 frames of the loyalty payload, 48 kHz, like the device's broadcast
  const out = execFileSync('python3', [path.join(REPO_ROOT, 'encode.py'), '--cafe', '1', '--key', '-', '--counter', String(COUNTER),
    wav, '0.8', '48000', '6'], { input: KEY.toString('hex') + '\n' }).toString();
  assert.match(out, /^payload 00 01 11 9a /);          // 70042 & 0xffff = 4506 = 0x119a
  server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(REPO_ROOT, 'server', 'src', 'main.ts')], {
    env: { ...process.env, LOYALTY_DB: dbPath, PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit'],
  });
  base = await new Promise<string>((resolve, reject) => {
    server!.on('exit', c => reject(new Error('server exited ' + c)));
    server!.stdout!.on('data', (d: Buffer) => { const m = /listening on (http:\S+)/.exec(String(d)); if (m) resolve(m[1]); });
  });
});

after(() => {
  if (server) { server.removeAllListeners('exit'); server.kill('SIGTERM'); }
  fs.rmSync(tmp, { recursive: true, force: true });
});

interface PageState {
  loyalty: { hex: string; cafe: number; counter16: number; result: string | null; counter?: number; stamps?: number }[];
  overlay: string; overlayClass: string; debug: string; status: string;
}

/** Opens the page in a fresh headless Chrome profile (= a new customer) with the WAV as microphone. */
async function runChrome(shot: string, secs = 30): Promise<PageState | null> {
  const prof = fs.mkdtempSync(path.join(tmp, 'chrome-'));
  const dbgPort = 9800 + Math.floor(Math.random() * 150);
  const chrome = spawn(CHROME!, [
    '--headless=new', `--remote-debugging-port=${dbgPort}`, `--user-data-dir=${prof}`,
    '--no-first-run', '--no-default-browser-check', '--autoplay-policy=no-user-gesture-required',
    '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
    '--disable-features=AudioServiceOutOfProcess,AudioServiceSandbox',   // else macOS's sandboxed audio service reads silence
    `--use-file-for-fake-audio-capture=${wav}%noloop`, base + '/?autostart=1&debug=1',
  ], { stdio: 'ignore' });
  try {
    let ws: WebSocket | null = null;
    for (let i = 0; i < 50 && !ws; i++) {
      await sleep(200);
      try {
        const list = await (await fetch(`http://127.0.0.1:${dbgPort}/json/list`)).json() as { type: string; url: string; webSocketDebuggerUrl: string }[];
        const page = list.find(t => t.type === 'page' && t.url.startsWith(base));
        if (page) ws = new WebSocket(page.webSocketDebuggerUrl);
      } catch { /* not up yet */ }
    }
    if (!ws) throw new Error('could not attach to Chrome');
    await new Promise((r, j) => { ws!.onopen = r; ws!.onerror = j; });
    let id = 0; const pending = new Map<number, (m: any) => void>();
    ws.onmessage = ev => { const m = JSON.parse(String(ev.data)); pending.get(m.id)?.(m); pending.delete(m.id); };
    const evaluate = (expression: string) => new Promise<any>(r => {
      const i = ++id; pending.set(i, r);
      ws!.send(JSON.stringify({ id: i, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
    });
    const probe = `JSON.stringify({ loyalty: (window.__rx || {}).loyalty || [],
      overlay: document.getElementById('ok').innerText, overlayClass: document.getElementById('ok').className,
      debug: document.getElementById('paytxt').textContent, status: document.getElementById('status').textContent })`;
    let st: PageState | null = null;
    const t0 = Date.now();
    while (Date.now() - t0 < secs * 1000) {
      await sleep(300);
      const r = await evaluate(probe);
      st = r.result?.result?.value ? JSON.parse(r.result.result.value) : null;
      if (st && st.loyalty.length && st.loyalty[0].result !== null) { await sleep(1500); st = JSON.parse((await evaluate(probe)).result.result.value); break; }
    }
    if (process.env.E2E_SCREENSHOT_DIR) {      // optional: look at the result screen
      const i = ++id;
      const shotRes = await new Promise<any>(r => { pending.set(i, r); ws!.send(JSON.stringify({ id: i, method: 'Page.captureScreenshot', params: { format: 'png' } })); });
      fs.writeFileSync(path.join(process.env.E2E_SCREENSHOT_DIR, shot + '.png'), Buffer.from(shotRes.result.data, 'base64'));
    }
    ws.close();
    return st;
  } finally {
    chrome.kill('SIGKILL');
    await sleep(300);
  }
}

const stamps = () => {
  const db = openDb(dbPath);
  try { return db.prepare('SELECT user_id, counter FROM stamps').all() as { user_id: number; counter: number }[]; } finally { db.close(); }
};

test('customer 1: the code is heard, verified and stamped; the UI shows the rebuilt counter', { skip: !CHROME && 'Chrome not found (set CHROME)' }, async () => {
  const st = await runChrome('ok');
  assert.ok(st, 'page state');
  assert.equal(st.loyalty.length, 1, 'one payload decoded and posted');
  const e = st.loyalty[0];
  assert.equal(e.cafe, 1);
  assert.equal(e.counter16, COUNTER & 0xffff);
  assert.equal(e.result, 'ok');
  assert.equal(e.counter, COUNTER);
  assert.equal(e.stamps, 1);
  assert.match(st.overlayClass, /\bshow\b/);
  assert.doesNotMatch(st.overlayClass, /fail/);
  assert.match(st.overlay, new RegExp(`Code #${COUNTER}\\b`));
  assert.match(st.overlay, /کافه تست/);
  assert.match(st.overlay, /مهرهای شما در این کافه: ۱/);
  assert.match(st.debug, new RegExp(`cafe ID 1 +counter \\(low 16 bits\\) ${COUNTER & 0xffff}`));
  assert.match(st.debug, /loyalty payload 00 01 11 9a [0-9a-f]{2} [0-9a-f]{2} [0-9a-f]{2} [0-9a-f]{2}/);
  assert.match(st.debug, new RegExp(`server: ok +counter ${COUNTER} +stamps 1`));
  assert.deepEqual(stamps().map(s => s.counter), [COUNTER]);
});

test('customer 2 replays the same broadcast: already used, Persian error, no second stamp', { skip: !CHROME && 'Chrome not found (set CHROME)' }, async () => {
  const st = await runChrome('already_used');
  assert.ok(st);
  assert.equal(st.loyalty[0]?.result, 'already_used');
  assert.match(st.overlayClass, /\bfail\b/);
  assert.match(st.overlay, /این کد قبلاً استفاده شده/);
  assert.equal(stamps().length, 1);
});
