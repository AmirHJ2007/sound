// Loyalty payload v1 (see PROTOCOL.md section 8).
//
//   bytes 0-1  cafe ID           uint16 BE
//   bytes 2-3  counter & 0xFFFF  uint16 BE
//   bytes 4-7  MAC = HMAC-SHA256(key, 0x01 || cafe ID (2 BE) || counter (4 BE))[0..4]
import { createHmac, timingSafeEqual } from 'node:crypto';

export const PAYLOAD_LEN = 8;
export const MAC_VERSION = 0x01;
export const KEY_LEN = 16;
export const U32_MAX = 0xffffffff;

export interface ParsedPayload {
  cafeId: number;
  counter16: number;
  mac: Buffer;
}

export function computeMac(key: Uint8Array, cafeId: number, counter: number): Buffer {
  if (key.length !== KEY_LEN) throw new Error('key must be 16 bytes');
  const msg = Buffer.alloc(7);
  msg[0] = MAC_VERSION;
  msg.writeUInt16BE(cafeId, 1);
  msg.writeUInt32BE(counter, 3);
  return createHmac('sha256', key).update(msg).digest().subarray(0, 4);
}

export function buildPayload(key: Uint8Array, cafeId: number, counter: number): Buffer {
  const p = Buffer.alloc(PAYLOAD_LEN);
  p.writeUInt16BE(cafeId, 0);
  p.writeUInt16BE(counter % 0x10000, 2);
  computeMac(key, cafeId, counter).copy(p, 4);
  return p;
}

/** Parses 16 hex digits (spaces allowed). Returns null for anything else. */
export function parsePayloadHex(hex: unknown): ParsedPayload | null {
  if (typeof hex !== 'string') return null;
  const clean = hex.replace(/\s+/g, '');
  if (!/^[0-9a-fA-F]{16}$/.test(clean)) return null;
  const b = Buffer.from(clean, 'hex');
  return { cafeId: b.readUInt16BE(0), counter16: b.readUInt16BE(2), mac: b.subarray(4, 8) };
}

export function macEquals(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The 32-bit counter whose low 16 bits are `low16` and which is nearest to `last`;
 * on a tie (exactly 32768 away) the forward value wins.  Values outside 0..2^32-1
 * are never returned (the other direction is used instead).
 */
export function reconstructCounter(low16: number, last: number): number {
  const d = (low16 - (last % 0x10000) + 0x10000) % 0x10000;   // forward distance, 0..65535
  if (d === 0) return last;
  const fwd = last + d, back = last - (0x10000 - d);
  const fwdOk = fwd <= U32_MAX, backOk = back >= 0;
  if (fwdOk && (d <= 0x8000 || !backOk)) return fwd;
  return backOk ? back : fwd;
}

/** All 32-bit values with these low 16 bits within one wrap of `c` (used to tell "too old" from "forged"). */
export function neighbours(c: number): number[] {
  return [c - 0x10000, c + 0x10000].filter(v => v >= 0 && v <= U32_MAX);
}
