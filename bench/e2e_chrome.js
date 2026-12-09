// End-to-end test of index.html in headless Chromium with a WAV file as the microphone.
//   node e2e_chrome.js <wav dir>        (WAVs from make_e2e_wavs.py)
// Serves the repo on http://127.0.0.1 (a secure context, so getUserMedia works), starts Chrome with
//   --use-fake-device-for-media-stream --use-file-for-fake-audio-capture=<wav>%noloop
// and reads window.__rx (decoded messages) through the DevTools protocol.
'use strict';
const http = require('http'), fs = require('fs'), path = require('path'), os = require('os');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const WAVS = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'us_e2e'));
const CHROME = process.env.CHROME || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/chromium', '/usr/bin/google-chrome',
].find(p => fs.existsSync(p));

const CASES = [
  { wav: 'sig_0dB_48k.wav', expect: 'CAFE42', secs: 16 },
  { wav: 'sig_m6dB_44k.wav', expect: 'K7Q2XM', secs: 16, rate: 44100 },
  { wav: 'sig_m12dB_48k.wav', expect: 'Z9W3PT', secs: 16 },
  { wav: 'noise_60s.wav', expect: null, secs: 62 },
  { wav: 'foreign_v1_60s.wav', expect: null, secs: 62 },
];

function serve() {
  return new Promise(res => {
    const srv = http.createServer((req, rsp) => {
      const f = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html');
      if (!f.startsWith(ROOT) || !fs.existsSync(f)) { rsp.writeHead(404); return rsp.end(); }
      rsp.writeHead(200, { 'content-type': f.endsWith('.html') ? 'text/html; charset=utf-8' : 'application/octet-stream' });
      fs.createReadStream(f).pipe(rsp);
    }).listen(0, '127.0.0.1', () => res(srv));
  });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function runCase(c, port) {
  const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'us_chrome_'));
  const dbgPort = 9400 + Math.floor(Math.random() * 400);
  const url = `http://127.0.0.1:${port}/index.html?autostart=1&debug=1` + (c.rate ? `&rate=${c.rate}` : '');
  const chrome = spawn(CHROME, [
    '--headless=new', `--remote-debugging-port=${dbgPort}`, `--user-data-dir=${prof}`,
    '--no-first-run', '--no-default-browser-check', '--autoplay-policy=no-user-gesture-required',
    '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--disable-features=AudioServiceOutOfProcess,AudioServiceSandbox',   // else macOS's sandboxed audio service cannot read the WAV (input is all zeros)
    `--use-file-for-fake-audio-capture=${path.join(WAVS, c.wav)}${process.env.NOLOOP === "0" ? "" : "%noloop"}`, url,
  ], { stdio: 'ignore' });
  try {
    let ws;
    for (let i = 0; i < 50 && !ws; i++) {
      await sleep(200);
      try {
        const list = await (await fetch(`http://127.0.0.1:${dbgPort}/json/list`)).json();
        const page = list.find(t => t.type === 'page' && t.url.includes('index.html'));
        if (page) ws = new WebSocket(page.webSocketDebuggerUrl);
      } catch (e) { /* not up yet */ }
    }
    if (!ws) throw new Error('could not attach to Chrome');
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
    let id = 0; const pending = new Map();
    ws.onmessage = ev => { const m = JSON.parse(ev.data); if (pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
    const evaluate = expr => new Promise(r => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true } })); });
    const t0 = Date.now(); let st = null, startedAt = null;
    while (Date.now() - t0 < c.secs * 1000) {
      await sleep(250);
      const r = await evaluate('JSON.stringify(window.__rx || null)');
      st = r.result && r.result.result && r.result.result.value ? JSON.parse(r.result.result.value) : null;
      if (st && st.started && startedAt === null) startedAt = Date.now();
      if (c.expect && st && st.messages.length) break;
    }
    ws.close();
    const msgs = st ? st.messages : [];
    const good = c.expect ? msgs.filter(m => m.text === c.expect) : [];
    const bad = msgs.filter(m => m.text !== c.expect);
    const pass = st && st.started && (c.expect ? good.length > 0 && bad.length === 0 : msgs.length === 0);
    return { wav: c.wav, pass, sampleRate: st && st.sampleRate, heard: st && +(st.samples / (st.sampleRate || 1)).toFixed(1), level: st && +st.level.toFixed(1), peak: st && st.peak, decoded: msgs.map(m => m.text), frames: st ? st.frames.length : 0,
             ttfd: good.length ? +good[0].t.toFixed(2) : null, nfix: good.length ? good[0].nfix : null, combined: good.length ? good[0].combined : null };
  } finally {
    chrome.kill('SIGKILL');
    await sleep(300);
    fs.rmSync(prof, { recursive: true, force: true });
  }
}

(async () => {
  if (!CHROME) { console.error('Chrome not found; set CHROME=/path/to/chrome'); process.exit(2); }
  const srv = await serve();
  const port = srv.address().port;
  let fails = 0;
  for (const c of CASES.filter(c => !process.argv[3] || c.wav.includes(process.argv[3]))) {
    const r = await runCase(c, port);
    if (!r.pass) fails++;
    console.log(JSON.stringify(r));
  }
  srv.close();
  console.log(fails ? `${fails} case(s) FAILED` : 'all cases passed');
  process.exit(fails ? 1 : 0);
})();
