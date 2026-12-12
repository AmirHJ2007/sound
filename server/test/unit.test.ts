import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { buildPayload, reconstructCounter } from '../src/payload.ts';
import { createCafe, openDb, resyncCafe, rotateKey, getCafe } from '../src/db.ts';
import { redeem, type Policy, type RedeemResponse } from '../src/redeem.ts';
import { firmwareSnippet } from '../src/admin.ts';
import { resolveDbPath, REPO_ROOT } from '../src/config.ts';

const KEY = Buffer.from('key-cafe-0001-!!', 'ascii');
const HOUR = 3600_000;

describe('payload test vectors', () => {
  const vectors: [number, string][] = [
    [1, '00 01 00 01 bc 4b 0a 84'],
    [2, '00 01 00 02 aa e7 ad 88'],
    [65535, '00 01 ff ff 8a 56 a5 ae'],
    [65536, '00 01 00 00 52 9d d5 30'],
    [65537, '00 01 00 01 ef 14 b3 e1'],
    [123456789, '00 01 cd 15 73 e7 97 90'],
  ];
  for (const [counter, hex] of vectors)
    test(`counter ${counter}`, () => assert.equal(buildPayload(KEY, 1, counter).toString('hex'), hex.replace(/ /g, '')));
});

describe('counter reconstruction', () => {
  const cases: [low16: number, last: number, want: number, why: string][] = [
    [5, 0, 5, 'simple forward'],
    [1, 65535, 65537, 'forward across the 65536 wrap'],
    [0, 65535, 65536, 'exactly onto the wrap'],
    [65535, 65540, 65535, 'backward across the wrap'],
    [65530, 3, 65530, 'backward would be negative, so forward'],
    [32768, 0, 32768, 'tie (32768 either way) prefers forward'],
    [32769, 65536, 32769, 'just past half a wrap goes backward'],
    [5, 0xfffffff0, 0xffff0005, 'near 2^32 - 1: forward would overflow, so backward'],
    [7, 1_000_000, 983_047, 'backward within the same wrap'],
    [5, 1_043_040, 1_048_581, 'forward into the next wrap'],
  ];
  for (const [low, last, want, why] of cases)
    test(why, () => assert.equal(reconstructCounter(low, last), want));

  test('every low16 lands within (last-32768, last+32768]', () => {
    for (const last of [0, 1, 19, 65535, 65536, 1_234_567, 0xffffffff - 5])
      for (let low = 0; low < 65536; low += 97) {
        const c = reconstructCounter(low, last);
        assert.equal(c % 65536, low);
        assert.ok(c >= 0 && c <= 0xffffffff);
        if (last >= 32768 && last <= 0xffffffff - 32768) assert.ok(c > last - 32768 && c <= last + 32768);
      }
  });
});

// ---------------------------------------------------------------------------------------------

const policy: Policy = { stampIntervalSec: 0, invalidMax: 1000, invalidWindowSec: 900, newUserMax: 1000, newUserWindowSec: 3600 };

function setup(p: Partial<Policy> = {}) {
  const db = openDb(':memory:');
  createCafe(db, 'Café Test', { id: 1, key: KEY });
  const pol = { ...policy, ...p };
  let t = Date.UTC(2026, 0, 1);
  const users = new Map<string, string>();
  /** Redeem `counter` as `user` (a name; its token is remembered) from `ip`. */
  const r = (counter: number | string, user = 'alice', ip = '10.0.0.1'): RedeemResponse => {
    const payload = typeof counter === 'string' ? counter : buildPayload(KEY, 1, counter).toString('hex');
    const out = redeem(db, pol, { payload, token: users.get(user), ip, now: t });
    if (out.user_token) users.set(user, out.user_token);
    return out;
  };
  return { db, r, advance: (ms: number) => { t += ms; }, last: () => getCafe(db, 1)!.last_counter };
}

describe('redemption rules', () => {
  test('valid code -> ok with the full counter and the stamp count', () => {
    const { r, last } = setup();
    const a = r(1);
    assert.equal(a.result, 'ok');
    assert.ok(a.user_token, 'a new user gets a token');
    assert.deepEqual({ ...a, user_token: undefined }, { result: 'ok', cafe_id: 1, cafe_name: 'Café Test', counter: 1, stamps: 1, user_token: undefined });
    const b = r(2);
    assert.equal(b.result, 'ok');
    assert.equal(b.user_token, undefined, 'a known user is not given a new token');
    assert.equal(b.result === 'ok' && b.stamps, 2);
    assert.equal(last(), 2);
  });

  test('replay is rejected (same user and a different user)', () => {
    const { r } = setup();
    assert.equal(r(5).result, 'ok');
    assert.equal(r(5).result, 'already_used');
    assert.equal(r(5, 'bob').result, 'already_used');
  });

  test('sequence across the 65536 wrap: 65535, 65536, 65537', () => {
    const { r, last } = setup();
    assert.equal(r(30000).result, 'ok');
    assert.equal(r(60000).result, 'ok');
    for (const c of [65535, 65536, 65537]) {
      const out = r(c);
      assert.equal(out.result, 'ok', `counter ${c}`);
      assert.equal(out.result === 'ok' && out.counter, c);
    }
    assert.equal(last(), 65537);
    // 65537 and 1 share the low 16 bits (00 01) but have different MACs
    assert.equal(r(1, 'bob').result, 'too_old', 'code 1 (same low bits as 65537) is recognised as old');
  });

  test('out-of-order redemption inside the 20-code back window', () => {
    const { r, last } = setup();
    assert.equal(r(100, 'alice').result, 'ok');
    assert.equal(r(95, 'bob').result, 'ok');        // pressed earlier, redeemed later
    assert.equal(r(81, 'carol').result, 'ok');      // last - 19: the oldest accepted
    assert.equal(last(), 100, 'last_counter never moves backwards');
    assert.equal(r(95, 'dave').result, 'already_used');
  });

  test('too old: counter <= last_counter - 20', () => {
    const { r } = setup();
    assert.equal(r(100, 'alice').result, 'ok');
    assert.equal(r(80, 'bob').result, 'too_old');   // last - 20
    assert.equal(r(3, 'bob').result, 'too_old');
  });

  test('too old by more than half a wrap is still reported as too_old, not invalid', () => {
    const { r } = setup();
    for (const c of [30_000, 60_000, 90_000, 100_000]) assert.equal(r(c, 'u' + c).result, 'ok');
    // 30001 reconstructs to 95537 (nearest to 100000); its MAC only matches 30001, which is too old
    assert.equal(r(30_001, 'bob').result, 'too_old');
  });

  test('a large forward gap of unused codes is accepted (up to last + 32767)', () => {
    const { r, last } = setup();
    assert.equal(r(1).result, 'ok');
    assert.equal(r(32_768, 'bob').result, 'ok');            // 1 + 32767
    assert.equal(last(), 32_768);
    assert.equal(r(32_768 + 32_767, 'carol').result, 'ok');  // another full forward window
    assert.equal(last(), 65_535);
  });

  test('just beyond the forward window is not accepted', () => {
    const { r, last } = setup();
    assert.equal(r(10).result, 'ok');
    // low16 of 10+32768 is exactly half a wrap away; it reconstructs forward to 32778 > 10 + 32767
    assert.notEqual(r(10 + 32_768, 'bob').result, 'ok');
    assert.equal(last(), 10);
  });

  test('forged MAC, malformed payload and unknown cafe', () => {
    const { r } = setup();
    const good = buildPayload(KEY, 1, 7).toString('hex');
    const forged = good.slice(0, 8) + (good.slice(8) === '00000000' ? '00000001' : '00000000');
    assert.equal(r(forged).result, 'invalid');
    assert.equal(r(buildPayload(Buffer.alloc(16, 9), 1, 7).toString('hex')).result, 'invalid');
    assert.equal(r('zz').result, 'invalid');
    assert.equal(r(good + '00').result, 'invalid');
    const unknown = buildPayload(KEY, 2, 7).toString('hex');
    assert.deepEqual({ ...r(unknown), user_token: undefined }, { result: 'unknown_cafe', cafe_id: 2, user_token: undefined });
    assert.equal(r(7).result, 'ok', 'the forged attempts did not consume the real code');
  });

  test('used-counter table is a sliding window', () => {
    const { db, r } = setup();
    for (let c = 1; c <= 200; c++) assert.equal(r(c, 'u' + c).result, 'ok');
    const rows = db.prepare('SELECT counter FROM used_counters ORDER BY counter').all() as { counter: number }[];
    assert.deepEqual(rows.map(x => x.counter), Array.from({ length: 20 }, (_, i) => 181 + i));
  });
});

describe('rate limits', () => {
  test('one stamp per user per cafe per hour; the code is not consumed', () => {
    const { r, advance } = setup({ stampIntervalSec: 3600 });
    assert.equal(r(1).result, 'ok');
    advance(10 * 60_000);
    const lim = r(2);
    assert.equal(lim.result, 'rate_limited');
    assert.equal(lim.result === 'rate_limited' && lim.reason, 'stamp');
    assert.equal(lim.result === 'rate_limited' && lim.retry_after, 50 * 60);
    assert.equal(r(2, 'bob').result, 'ok', 'another user can still use code 2');
    assert.equal(r(3, 'bob').result, 'rate_limited');
    advance(HOUR);
    assert.equal(r(3, 'alice').result, 'ok');
  });

  test('stamp interval is configurable (0 disables it)', () => {
    const { r } = setup({ stampIntervalSec: 0 });
    for (let c = 1; c <= 5; c++) assert.equal(r(c).result, 'ok');
    const short = setup({ stampIntervalSec: 60 });
    assert.equal(short.r(1).result, 'ok');
    assert.equal(short.r(2).result, 'rate_limited');
    short.advance(61_000);
    assert.equal(short.r(2).result, 'ok');
  });

  test('invalid MAC attempts are limited per user', () => {
    const { r, advance } = setup({ invalidMax: 5, invalidWindowSec: 900 });
    const forged = '000100090000000f';
    for (let i = 0; i < 5; i++) assert.equal(r(forged, 'mallory', '10.0.0.' + i).result, 'invalid');
    const lim = r(9, 'mallory', '10.9.9.9');                   // even a valid code, new IP
    assert.equal(lim.result, 'rate_limited');
    assert.equal(lim.result === 'rate_limited' && lim.reason, 'invalid');
    assert.equal(r(9, 'bob', '10.9.9.8').result, 'ok', 'other users are not affected');
    advance(901_000);
    assert.equal(r(10, 'mallory', '10.9.9.9').result, 'ok', 'the lockout expires');
  });

  test('invalid MAC attempts are limited per IP (rotating identities does not help)', () => {
    const { r } = setup({ invalidMax: 5 });
    for (let i = 0; i < 5; i++) assert.equal(r('000100090000000f', 'sybil' + i, '203.0.113.7').result, 'invalid');
    const lim = r(9, 'sybil-new', '203.0.113.7');
    assert.equal(lim.result === 'rate_limited' && lim.reason, 'invalid');
    assert.equal(r(9, 'sybil-new', '198.51.100.1').result, 'ok', 'the limit is per IP: the same user elsewhere is fine');
  });

  test('new anonymous users are limited per IP', () => {
    const { r } = setup({ newUserMax: 3 });
    for (let i = 0; i < 3; i++) assert.equal(r(i + 1, 'n' + i, '192.0.2.1').result, 'ok');
    const lim = r(10, 'n9', '192.0.2.1');
    assert.equal(lim.result === 'rate_limited' && lim.reason, 'new_user');
    assert.equal(r(10, 'n0', '192.0.2.1').result, 'ok', 'existing users keep working');
  });
});

describe('admin', () => {
  test('resync after a flash wipe', () => {
    const { db, r, last } = setup();
    assert.equal(r(5000).result, 'ok');
    assert.equal(r(1, 'bob').result, 'too_old');
    resyncCafe(db, 1, 0);
    assert.equal(last(), 0);
    assert.equal(r(1, 'bob').result, 'ok');
  });

  test('rotate-key invalidates old codes', () => {
    const { db, r } = setup();
    const k = rotateKey(db, 1);
    assert.notDeepEqual(Buffer.from(k.key), KEY);
    assert.equal(r(1).result, 'invalid');
  });

  test('createCafe makes a random 16-byte key and the firmware snippet', () => {
    const db = openDb(':memory:');
    const a = createCafe(db, 'A'), b = createCafe(db, 'B');
    assert.equal(a.id, 1); assert.equal(b.id, 2);
    assert.equal(a.key.length, 16);
    assert.notDeepEqual(Buffer.from(a.key), Buffer.from(b.key));
    const s = firmwareSnippet(a);
    assert.match(s, /const uint16_t CAFE_ID = 1;/);
    assert.equal(s.match(/0x[0-9a-f]{2}/g)!.length, 16);
    assert.throws(() => createCafe(db, 'dup', { id: 1 }), /already exists/);
  });

  test('the key database may not live inside the repository', () => {
    assert.throws(() => resolveDbPath({ LOYALTY_DB: REPO_ROOT + '/server/loyalty.db' }), /inside the repository/);
    assert.ok(resolveDbPath({ LOYALTY_DB: '/tmp/x/loyalty.db' }).endsWith('loyalty.db'));
  });
});
