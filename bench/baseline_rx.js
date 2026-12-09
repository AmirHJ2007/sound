// Baseline receiver: the decoder of the previous index.html (bench/legacy_index.html),
// copied verbatim (analyse / step / symbol / process), with the DOM removed.
'use strict';
function createBaselineReceiver(opt) {
  let F0 = opt.fLow ?? 17500; const STEP = 100, NT = 17;
  const WIN_S = 0.020, HOP_S = 0.005;
  const RATIO = 5;
  const FLOOR = 0.00008;
  const MIN_FRAMES = 3, MIN_START = 12, END_GAP = 2, TIMEOUT = 60;
  const onMessage = opt.onMessage || (() => {});
  let paused = false;
  let N, HOP, win, winSum, coef, buf, bufLen;
  let run = { k: -1, n: 0, miss: 0 }, pkt = null, idle = 0, level = 0;

  function crc8(bytes) {
    let c = 0;
    for (const b of bytes) { c ^= b; for (let i = 0; i < 8; i++) c = c & 0x80 ? ((c << 1) ^ 0x07) & 0xFF : (c << 1) & 0xFF; }
    return c;
  }
  function setup(fs) {
    N = Math.round(WIN_S * fs); HOP = Math.round(HOP_S * fs);
    win = new Float32Array(N); winSum = 0;
    for (let i = 0; i < N; i++) { win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1)); winSum += win[i]; }
    coef = new Float32Array(NT);
    for (let k = 0; k < NT; k++) coef[k] = 2 * Math.cos(2 * Math.PI * (F0 + STEP * k) / fs);
    buf = new Float32Array(N + 8192); bufLen = 0;
  }
  function analyse(off) {
    const amps = new Float32Array(NT);
    for (let k = 0; k < NT; k++) {
      let s1 = 0, s2 = 0; const c = coef[k];
      for (let i = 0; i < N; i++) { const s0 = buf[off + i] * win[i] + c * s1 - s2; s2 = s1; s1 = s0; }
      amps[k] = 2 * Math.sqrt(Math.max(0, s1 * s1 + s2 * s2 - c * s1 * s2)) / winSum;
    }
    let best = 0;
    for (let k = 1; k < NT; k++) if (amps[k] > amps[best]) best = k;
    let rest = 0; for (let k = 0; k < NT; k++) if (k !== best) rest += amps[k];
    rest /= (NT - 1);
    level = Math.max(level * 0.9, amps[best]);
    return (amps[best] > FLOOR && amps[best] > RATIO * rest) ? best : -1;
  }
  function step(k) {
    if (k >= 0 && k === run.k) { run.n++; run.miss = 0; return; }
    if (k < 0 && run.k >= 0 && ++run.miss < END_GAP) return;
    if (run.k >= 0) symbol(run.k, run.n);
    run = k >= 0 ? { k, n: 1, miss: 0 } : { k: -1, n: 0, miss: 0 };
    if (k < 0 && pkt && ++idle > TIMEOUT) pkt = null;
  }
  function symbol(k, n) {
    if (n < MIN_FRAMES) return;
    idle = 0;
    if (k === 0) { if (n >= MIN_START) pkt = { nib: [] }; return; }
    if (!pkt) return;
    pkt.nib.push(k - 1);
    const nib = pkt.nib;
    if (nib.length < 2) return;
    const len = (nib[0] << 4) | nib[1];
    if (len < 1 || len > 32) { pkt = null; return; }
    if (nib.length < 2 * (len + 2)) return;
    const bytes = [];
    for (let i = 0; i < nib.length; i += 2) bytes.push((nib[i] << 4) | nib[i + 1]);
    pkt = null;
    if (crc8(bytes.slice(0, len + 1)) !== bytes[len + 1]) return;
    onMessage(new TextDecoder().decode(new Uint8Array(bytes.slice(1, len + 1))));
  }
  function process(input) {
    if (bufLen + input.length > buf.length) { const nb = new Float32Array(bufLen + input.length + 8192); nb.set(buf.subarray(0, bufLen)); buf = nb; }
    buf.set(input, bufLen); bufLen += input.length;
    let off = 0;
    while (off + N <= bufLen) { const k = analyse(off); if (!paused) step(k); off += HOP; }
    buf.copyWithin(0, off, bufLen); bufLen -= off;
  }
  setup(opt.sampleRate);
  return { process };
}
module.exports = { createBaselineReceiver };
