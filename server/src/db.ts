import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { KEY_LEN, U32_MAX } from './payload.ts';

/** Accepted range: last_counter - BACK_WINDOW < counter <= last_counter + FORWARD_WINDOW. */
export const BACK_WINDOW = 20;
export const FORWARD_WINDOW = 32767;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS cafes (
  id           INTEGER PRIMARY KEY CHECK (id BETWEEN 0 AND 65535),
  name         TEXT    NOT NULL,
  key          BLOB    NOT NULL CHECK (length(key) = ${KEY_LEN}),
  last_counter INTEGER NOT NULL DEFAULT 0 CHECK (last_counter BETWEEN 0 AND ${U32_MAX}),
  created_at   INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS used_counters (
  cafe_id INTEGER NOT NULL REFERENCES cafes(id) ON DELETE CASCADE,
  counter INTEGER NOT NULL,
  used_at INTEGER NOT NULL,
  PRIMARY KEY (cafe_id, counter)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS users (
  id         INTEGER PRIMARY KEY,
  token_hash BLOB    NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS stamps (
  id         INTEGER PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id),
  cafe_id    INTEGER NOT NULL REFERENCES cafes(id),
  counter    INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS stamps_user_cafe ON stamps (user_id, cafe_id, created_at);
CREATE TABLE IF NOT EXISTS rate_events (
  kind    TEXT    NOT NULL,
  subject TEXT    NOT NULL,
  at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS rate_events_lookup ON rate_events (kind, subject, at);
CREATE INDEX IF NOT EXISTS rate_events_at ON rate_events (at);
`;

export function openDb(dbPath: string): DatabaseSync {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    if (!fs.existsSync(dbPath)) fs.closeSync(fs.openSync(dbPath, 'a', 0o600));
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 10000; PRAGMA foreign_keys = ON;');
  if (dbPath !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  return db;
}

/** Runs fn inside BEGIN IMMEDIATE … COMMIT: the write lock is taken up front, so concurrent
 *  redemptions (in this or another process) are serialised and cannot both see a counter as unused. */
export function immediate<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export interface CafeRow {
  id: number;
  name: string;
  key: Uint8Array;
  last_counter: number;
}

export function getCafe(db: DatabaseSync, id: number): CafeRow | undefined {
  return db.prepare('SELECT id, name, key, last_counter FROM cafes WHERE id = ?').get(id) as CafeRow | undefined;
}

export function createCafe(db: DatabaseSync, name: string, opts: { id?: number; key?: Uint8Array; now?: number } = {}): CafeRow {
  const key = opts.key ?? randomBytes(KEY_LEN);
  if (key.length !== KEY_LEN) throw new Error('key must be 16 bytes');
  return immediate(db, () => {
    let id = opts.id;
    if (id === undefined) {
      const r = db.prepare('SELECT coalesce(max(id), 0) + 1 AS next FROM cafes').get() as { next: number };
      id = r.next;
    }
    if (!Number.isInteger(id) || id < 0 || id > 65535) throw new Error('cafe id must be 0..65535');
    if (getCafe(db, id)) throw new Error(`cafe ${id} already exists`);
    db.prepare('INSERT INTO cafes (id, name, key, last_counter, created_at) VALUES (?, ?, ?, 0, ?)')
      .run(id, name, key, opts.now ?? Date.now());
    return getCafe(db, id)!;
  });
}

/** Sets last_counter (e.g. to 0 after the device's flash was wiped) and forgets the used counters. */
export function resyncCafe(db: DatabaseSync, id: number, counter: number): void {
  if (!Number.isInteger(counter) || counter < 0 || counter > U32_MAX) throw new Error('counter must be 0..4294967295');
  immediate(db, () => {
    const r = db.prepare('UPDATE cafes SET last_counter = ? WHERE id = ?').run(counter, id);
    if (r.changes !== 1) throw new Error(`no cafe ${id}`);
    db.prepare('DELETE FROM used_counters WHERE cafe_id = ?').run(id);
  });
}

/** New random key, counter back to 0: old codes (and any captured recordings) stop working. */
export function rotateKey(db: DatabaseSync, id: number): CafeRow {
  const key = randomBytes(KEY_LEN);
  return immediate(db, () => {
    const r = db.prepare('UPDATE cafes SET key = ?, last_counter = 0 WHERE id = ?').run(key, id);
    if (r.changes !== 1) throw new Error(`no cafe ${id}`);
    db.prepare('DELETE FROM used_counters WHERE cafe_id = ?').run(id);
    return getCafe(db, id)!;
  });
}

export function listCafes(db: DatabaseSync): { id: number; name: string; last_counter: number; stamps: number }[] {
  return db.prepare(`SELECT c.id, c.name, c.last_counter, (SELECT count(*) FROM stamps s WHERE s.cafe_id = c.id) AS stamps
                     FROM cafes c ORDER BY c.id`).all() as any;
}
