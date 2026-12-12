import os from 'node:os';
import path from 'node:path';

export interface Config {
  dbPath: string;
  host: string;
  port: number;
  /** Minimum seconds between two stamps for the same user at the same cafe (0 = no limit). */
  stampIntervalSec: number;
  /** Invalid attempts (bad MAC, malformed payload, unknown cafe) allowed per user and per IP in the window. */
  invalidMax: number;
  invalidWindowSec: number;
  /** New anonymous users one IP may create in the window. */
  newUserMax: number;
  newUserWindowSec: number;
  /** Take the client IP from the first X-Forwarded-For entry (only behind a trusted reverse proxy). */
  trustProxy: boolean;
  /** Origins allowed to call the API cross-origin (the page is normally served by this server). */
  corsOrigins: string[];
  /** The receiver page served at "/" (null = API only). */
  pageFile: string | null;
}

export const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');

function num(env: NodeJS.ProcessEnv, name: string, def: number): number {
  const v = env[name];
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number`);
  return n;
}

export function defaultDbPath(): string {
  return path.join(os.homedir(), '.cafe-loyalty', 'loyalty.db');
}

/**
 * The database holds the cafe keys, so it must never sit inside the repository.
 * Override with LOYALTY_DB=/secure/path/loyalty.db.
 */
export function resolveDbPath(env: NodeJS.ProcessEnv = process.env): string {
  const p = path.resolve(env.LOYALTY_DB || defaultDbPath());
  const rel = path.relative(REPO_ROOT, p);
  if (!rel.startsWith('..') && !path.isAbsolute(rel))
    throw new Error(`LOYALTY_DB (${p}) is inside the repository; keep the key database outside it`);
  return p;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    dbPath: resolveDbPath(env),
    host: env.HOST || '127.0.0.1',
    port: num(env, 'PORT', 8787),
    stampIntervalSec: num(env, 'STAMP_INTERVAL_SEC', 3600),
    invalidMax: num(env, 'INVALID_MAX', 10),
    invalidWindowSec: num(env, 'INVALID_WINDOW_SEC', 900),
    newUserMax: num(env, 'NEW_USER_MAX', 30),
    newUserWindowSec: num(env, 'NEW_USER_WINDOW_SEC', 3600),
    trustProxy: env.TRUST_PROXY === '1',
    corsOrigins: (env.CORS_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean),
    pageFile: env.PAGE_FILE === '' ? null : path.resolve(env.PAGE_FILE || path.join(REPO_ROOT, 'index.html')),
  };
}
