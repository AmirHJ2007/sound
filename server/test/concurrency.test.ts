// Concurrent double-submit: the same code posted at the same moment by many users must give exactly one stamp,
// both inside one server process and across several server processes sharing the database file.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { buildPayload } from '../src/payload.ts';
import { createCafe, openDb } from '../src/db.ts';
import { loadConfig } from '../src/config.ts';
import { createServer } from '../src/server.ts';

const KEY = Buffer.from('key-cafe-0001-!!', 'ascii');
const MAIN = path.join(import.meta.dirname, '..', 'src', 'main.ts');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'loyalty-conc-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const env = (dbPath: string, extra: Record<string, string> = {}) => ({
  ...process.env, LOYALTY_DB: dbPath, PORT: '0', NEW_USER_MAX: '10000', INVALID_MAX: '10000', STAMP_INTERVAL_SEC: '3600', PAGE_FILE: '', ...extra,
});

async function post(base: string, payload: string, token?: string) {
  const r = await fetch(base + '/api/redeem', {
    method: 'POST', body: JSON.stringify({ payload }),
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
  });
  return { status: r.status, ...(await r.json()) } as { status: number; result: string; user_token?: string };
}

function tally(rs: { result: string }[]) {
  const t: Record<string, number> = {};
  for (const r of rs) t[r.result] = (t[r.result] || 0) + 1;
  return t;
}

function freshDb(name: string) {
  const p = path.join(tmp, name);
  const db = openDb(p);
  createCafe(db, 'Concurrent Café', { id: 1, key: KEY });
  db.close();
  return p;
}

const stampCount = (p: string) => {
  const db = openDb(p);
  try { return (db.prepare('SELECT count(*) AS n FROM stamps').get() as { n: number }).n; } finally { db.close(); }
};

describe('concurrent double-submit', () => {
  test('one process: 40 users post the same code at once -> exactly one ok', async () => {
    const p = freshDb('one.db');
    const db = openDb(p);
    const srv = createServer(db, loadConfig(env(p)), () => {});
    await new Promise<void>(r => srv.listen(0, '127.0.0.1', r));
    const base = 'http://127.0.0.1:' + (srv.address() as AddressInfo).port;
    try {
      const code = buildPayload(KEY, 1, 7).toString('hex');
      const rs = await Promise.all(Array.from({ length: 40 }, () => post(base, code)));
      assert.deepEqual(tally(rs), { ok: 1, already_used: 39 });
      assert.ok(rs.filter(r => r.result === 'already_used').every(r => r.status === 409));
    } finally {
      await new Promise(r => srv.close(r));
      db.close();
    }
    assert.equal(stampCount(p), 1);
  });

  test('three processes on one database: 60 simultaneous posts of one code -> exactly one ok', async () => {
    const p = freshDb('multi.db');
    const procs: ChildProcess[] = [];
    try {
      const bases = await Promise.all([0, 1, 2].map(() => new Promise<string>((resolve, reject) => {
        const c = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', MAIN], { env: env(p), stdio: ['ignore', 'pipe', 'inherit'] });
        procs.push(c);
        c.on('exit', code => reject(new Error('server exited ' + code)));
        c.stdout!.on('data', (d: Buffer) => { const m = /listening on (http:\S+)/.exec(String(d)); if (m) resolve(m[1]); });
      })));
      // several codes, each hit 20 times spread over the three processes
      for (const counter of [11, 12, 13]) {
        const code = buildPayload(KEY, 1, counter).toString('hex');
        const rs = await Promise.all(Array.from({ length: 20 }, (_, i) => post(bases[i % 3], code)));
        assert.deepEqual(tally(rs), { ok: 1, already_used: 19 }, 'counter ' + counter);
      }
      // one user firing different codes at once across processes: the hourly limit still allows only one
      const { user_token } = await post(bases[0], '0001000000000000');
      assert.ok(user_token);
      const rs = await Promise.all([21, 22, 23, 24, 25, 26].map((c, i) => post(bases[i % 3], buildPayload(KEY, 1, c).toString('hex'), user_token)));
      assert.deepEqual(tally(rs), { ok: 1, rate_limited: 5 });
    } finally {
      for (const c of procs) { c.removeAllListeners('exit'); c.kill('SIGTERM'); }
    }
    assert.equal(stampCount(p), 4);
  });
});
