// Redemption rules (PROTOCOL.md section 8.3).  Pure logic over the database; no HTTP here.
import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Config } from './config.ts';
import { BACK_WINDOW, FORWARD_WINDOW, getCafe, immediate } from './db.ts';
import { computeMac, macEquals, neighbours, parsePayloadHex, reconstructCounter } from './payload.ts';

export type Policy = Pick<Config, 'stampIntervalSec' | 'invalidMax' | 'invalidWindowSec' | 'newUserMax' | 'newUserWindowSec'>;

export type RedeemResult =
  | { result: 'ok'; cafe_id: number; cafe_name: string; counter: number; stamps: number }
  | { result: 'invalid' }
  | { result: 'already_used'; cafe_id: number; cafe_name: string }
  | { result: 'too_old'; cafe_id: number; cafe_name: string }
  | { result: 'rate_limited'; reason: 'stamp' | 'invalid' | 'new_user'; retry_after: number }
  | { result: 'unknown_cafe'; cafe_id: number };

export type RedeemResponse = RedeemResult & { user_token?: string };

export interface RedeemRequest {
  payload: unknown;          // 16 hex digits
  token?: string | null;     // bearer token from an earlier response
  ip: string;
  now?: number;              // ms; injectable for tests
}

const hashToken = (t: string) => createHash('sha256').update(t).digest();

function countSince(db: DatabaseSync, kind: string, subject: string, since: number): { n: number; oldest: number | null } {
  return db.prepare('SELECT count(*) AS n, min(at) AS oldest FROM rate_events WHERE kind = ? AND subject = ? AND at > ?')
    .get(kind, subject, since) as { n: number; oldest: number | null };
}

function addEvent(db: DatabaseSync, kind: string, subject: string, now: number) {
  db.prepare('INSERT INTO rate_events (kind, subject, at) VALUES (?, ?, ?)').run(kind, subject, now);
}

const retryAfter = (oldest: number | null, windowMs: number, now: number) =>
  Math.max(1, Math.ceil(((oldest ?? now) + windowMs - now) / 1000));

/** Finds the user for a bearer token, or creates a new anonymous user (limited per IP). */
function resolveUser(db: DatabaseSync, p: Policy, token: string | null | undefined, ip: string, now: number):
  { userId: number; newToken?: string } | { limited: RedeemResult } {
  if (token && token.length <= 128) {
    const row = db.prepare('SELECT id FROM users WHERE token_hash = ?').get(hashToken(token)) as { id: number } | undefined;
    if (row) return { userId: row.id };
  }
  const windowMs = p.newUserWindowSec * 1000;
  const c = countSince(db, 'new_user', 'ip:' + ip, now - windowMs);
  if (c.n >= p.newUserMax)
    return { limited: { result: 'rate_limited', reason: 'new_user', retry_after: retryAfter(c.oldest, windowMs, now) } };
  const newToken = randomBytes(32).toString('base64url');
  const r = db.prepare('INSERT INTO users (token_hash, created_at) VALUES (?, ?)').run(hashToken(newToken), now);
  addEvent(db, 'new_user', 'ip:' + ip, now);
  return { userId: Number(r.lastInsertRowid), newToken };
}

export function redeem(db: DatabaseSync, p: Policy, req: RedeemRequest): RedeemResponse {
  const now = req.now ?? Date.now();
  const invalidMs = p.invalidWindowSec * 1000;
  // forget rate events older than every window
  db.prepare('DELETE FROM rate_events WHERE at <= ?').run(now - Math.max(invalidMs, p.newUserWindowSec * 1000));

  const u = resolveUser(db, p, req.token, req.ip, now);
  if ('limited' in u) return u.limited;
  const withToken = (r: RedeemResult): RedeemResponse => (u.newToken ? { ...r, user_token: u.newToken } : r);
  const subjects = ['u:' + u.userId, 'ip:' + req.ip];

  // Too many bad attempts from this user or IP: stop before touching any key (online MAC guessing).
  for (const s of subjects) {
    const c = countSince(db, 'invalid', s, now - invalidMs);
    if (c.n >= p.invalidMax)
      return withToken({ result: 'rate_limited', reason: 'invalid', retry_after: retryAfter(c.oldest, invalidMs, now) });
  }
  const bad = (r: RedeemResult): RedeemResponse => {
    for (const s of subjects) addEvent(db, 'invalid', s, now);
    return withToken(r);
  };

  const pl = parsePayloadHex(req.payload);
  if (!pl) return bad({ result: 'invalid' });

  return immediate(db, (): RedeemResponse => {
    const cafe = getCafe(db, pl.cafeId);
    if (!cafe) return bad({ result: 'unknown_cafe', cafe_id: pl.cafeId });
    const info = { cafe_id: cafe.id, cafe_name: cafe.name };
    const last = cafe.last_counter;

    const counter = reconstructCounter(pl.counter16, last);
    if (!macEquals(computeMac(cafe.key, cafe.id, counter), pl.mac)) {
      // A genuine code from more than half a wrap ago reconstructs to the wrong value; recognise it
      // so the customer is told "too old" rather than "invalid".  Not counted as a bad attempt.
      const older = neighbours(counter).find(c => c <= last - BACK_WINDOW && macEquals(computeMac(cafe.key, cafe.id, c), pl.mac));
      return older !== undefined ? withToken({ result: 'too_old', ...info }) : bad({ result: 'invalid' });
    }
    if (counter <= last - BACK_WINDOW) return withToken({ result: 'too_old', ...info });
    // Only reachable for a code exactly 32768 ahead (the reconstruction tie).  Genuine but unusable.
    if (counter > last + FORWARD_WINDOW) return withToken({ result: 'invalid' });

    if (db.prepare('SELECT 1 FROM used_counters WHERE cafe_id = ? AND counter = ?').get(cafe.id, counter))
      return withToken({ result: 'already_used', ...info });

    if (p.stampIntervalSec > 0) {
      const windowMs = p.stampIntervalSec * 1000;
      const prev = db.prepare('SELECT max(created_at) AS at FROM stamps WHERE user_id = ? AND cafe_id = ? AND created_at > ?')
        .get(u.userId, cafe.id, now - windowMs) as { at: number | null };
      // The code is not consumed: it stays valid for someone else (or for this user later).
      if (prev.at !== null)
        return withToken({ result: 'rate_limited', reason: 'stamp', retry_after: retryAfter(prev.at, windowMs, now) });
    }

    const newLast = Math.max(last, counter);
    db.prepare('INSERT INTO used_counters (cafe_id, counter, used_at) VALUES (?, ?, ?)').run(cafe.id, counter, now);
    db.prepare('UPDATE cafes SET last_counter = ? WHERE id = ?').run(newLast, cafe.id);
    db.prepare('DELETE FROM used_counters WHERE cafe_id = ? AND counter <= ?').run(cafe.id, newLast - BACK_WINDOW);
    db.prepare('INSERT INTO stamps (user_id, cafe_id, counter, created_at) VALUES (?, ?, ?, ?)').run(u.userId, cafe.id, counter, now);
    const { n } = db.prepare('SELECT count(*) AS n FROM stamps WHERE user_id = ? AND cafe_id = ?').get(u.userId, cafe.id) as { n: number };
    return withToken({ result: 'ok', ...info, counter, stamps: n });
  });
}
