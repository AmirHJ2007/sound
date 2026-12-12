import fs from 'node:fs';
import http from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import type { Config } from './config.ts';
import { redeem, type RedeemResponse } from './redeem.ts';

const STATUS: Record<RedeemResponse['result'], number> = {
  ok: 200, invalid: 422, already_used: 409, too_old: 410, rate_limited: 429, unknown_cafe: 404,
};

function clientIp(req: http.IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const xff = req.headers['x-forwarded-for'];
    const first = (Array.isArray(xff) ? xff[0] : xff)?.split(',')[0]?.trim();
    if (first) return first;
  }
  return req.socket.remoteAddress || 'unknown';
}

function readBody(req: http.IncomingMessage, limit = 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export function createServer(db: DatabaseSync, cfg: Config, log: (line: string) => void = console.log): http.Server {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://x');
    const origin = req.headers.origin;
    const headers: Record<string, string> = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
    if (origin && cfg.corsOrigins.includes(origin)) {
      Object.assign(headers, {
        'access-control-allow-origin': origin, vary: 'Origin',
        'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type, authorization',
        'access-control-max-age': '600',
      });
    }
    const json = (status: number, body: unknown, extra: Record<string, string> = {}) => {
      res.writeHead(status, { ...headers, ...extra, 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };

    try {
      if (req.method === 'OPTIONS') { res.writeHead(204, headers); return res.end(); }

      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html') && cfg.pageFile) {
        res.writeHead(200, { ...headers, 'content-type': 'text/html; charset=utf-8' });
        return fs.createReadStream(cfg.pageFile).pipe(res);
      }
      if (req.method === 'GET' && url.pathname === '/api/health') return json(200, { ok: true });

      if (req.method === 'POST' && url.pathname === '/api/redeem') {
        let body: { payload?: unknown };
        try { body = JSON.parse(await readBody(req)); } catch { return json(400, { result: 'invalid' }); }
        const auth = req.headers.authorization;
        const token = auth?.startsWith('Bearer ') ? auth.slice(7).trim() : null;
        const ip = clientIp(req, cfg.trustProxy);
        const out = redeem(db, cfg, { payload: body?.payload, token, ip });
        // never log keys, tokens or MACs: result, cafe and counter only
        log(`redeem ${out.result}` + ('cafe_id' in out ? ` cafe=${out.cafe_id}` : '') +
            ('counter' in out ? ` counter=${out.counter}` : '') + ('reason' in out ? ` reason=${out.reason}` : ''));
        const extra: Record<string, string> = out.result === 'rate_limited' ? { 'retry-after': String(out.retry_after) } : {};
        return json(STATUS[out.result], out, extra);
      }
      json(404, { error: 'not found' });
    } catch (e) {
      log('error ' + (e instanceof Error ? e.message : String(e)));
      if (!res.headersSent) json(500, { error: 'server error' });
      else res.destroy();
    }
  });
}
