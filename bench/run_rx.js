// Batch runner: node run_rx.js manifest.json results.json
// manifest: { jobs: [ { id, decoder: 'v1'|'v2', file (raw float32 LE), fs, opts } ] }
// Feeds each file in 2048-sample blocks (like ScriptProcessor) and records every decoded message.
'use strict';
const fs = require('fs');
const { loadModem } = require('./rxload');
const { createBaselineReceiver } = require('./baseline_rx');
const createReceiver = loadModem();
const man = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const out = [];
let cpu = 0, audio = 0;
for (const job of man.jobs) {
  const buf = fs.readFileSync(job.file);
  const x = new Float32Array(buf.buffer, buf.byteOffset, buf.length / 4);
  const msgs = [], frames = [];
  let pos = 0;
  const onMessage = (text, bytes, meta) => msgs.push({ t: pos / job.fs, text, hex: bytes ? Buffer.from(bytes).toString('hex') : null, meta });
  const opts = Object.assign({ sampleRate: job.fs, onMessage, onDebug: e => frames.push({ ok: e.ok, nfix: e.nfix, combined: e.combined }) }, job.opts || {});
  const rx = job.decoder === 'v1' ? createBaselineReceiver(opts) : createReceiver(opts);
  const t0 = process.hrtime.bigint();
  for (pos = 0; pos < x.length; pos += 2048) {
    rx.process(x.subarray(pos, Math.min(x.length, pos + 2048)));
    if (job.stopOnFirst && msgs.length) break;
  }
  cpu += Number(process.hrtime.bigint() - t0) / 1e9; audio += x.length / job.fs;
  out.push({ id: job.id, msgs, frames: frames.length });
}
fs.writeFileSync(process.argv[3], JSON.stringify({ results: out, cpu, audio }));
