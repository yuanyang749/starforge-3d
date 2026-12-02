import { createHash } from 'node:crypto';
import { Redis } from '@upstash/redis';

export type TelemetryEventName =
  | 'boot_complete'
  | 'sortie_start'
  | 'act_clear'
  | 'upgrade_pick'
  | 'sortie_end'
  | 'trophy_unlock'
  | 'gfx_change'
  | 'client_error';

export const ALLOWED_EVENTS: ReadonlySet<string> = new Set<TelemetryEventName>([
  'boot_complete',
  'sortie_start',
  'act_clear',
  'upgrade_pick',
  'sortie_end',
  'trophy_unlock',
  'gfx_change',
  'client_error',
]);

export const ALLOWED_SHIPS: ReadonlySet<string> = new Set([
  'astra',
  'opus',
  'morph',
  'aero',
]);

export interface LeaderboardEntry {
  pilotId: string;
  callsign: string;
  shipId: string;
  score: number;
  wave: number;
  kills: number;
  maxCombo: number;
  device: string;
  updatedAt: number;
}

let cachedRedis: Redis | null = null;
let cachedRedisSignature = '';

/**
 * Lazily instantiate the Upstash Redis REST client so Vite builds never fail
 * at import time when server-side env vars are absent.
 */
export function getRedis(): Redis {
  const url = process.env.UPSTASH_REDIS_REST_URL ?? process.env.KV_REST_API_URL ?? '';
  const token = process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.KV_REST_API_TOKEN ?? '';
  if (!url || !token) {
    throw new Error('Redis REST credentials missing (UPSTASH_REDIS_REST_URL / KV_REST_API_URL)');
  }
  const sig = `${url.slice(0, 24)}:${token.length}`;
  if (!cachedRedis || cachedRedisSignature !== sig) {
    cachedRedis = new Redis({ url, token });
    cachedRedisSignature = sig;
  }
  return cachedRedis;
}

export function keyPrefix(): string {
  const raw = process.env.STARFORGE_REDIS_PREFIX ?? 'sf';
  const clean = raw.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
  return clean || 'sf';
}

export function todayUtcDate(): string {
  return new Date().toISOString().slice(0, 10);
}

export function sanitizeId(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const clean = raw.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
  return clean.length >= 4 ? clean : fallback;
}

export function sanitizeToken(raw: unknown, fallback: string, maxLen = 36): string {
  if (typeof raw !== 'string') return fallback;
  const clean = raw.trim().replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, maxLen);
  return clean || fallback;
}

export function sanitizeCallsign(raw: unknown): string {
  if (typeof raw !== 'string') return 'ACE-PILOT';
  // Strip control characters and angle brackets while preserving CJK/alphanumeric/punctuation
  const clean = raw
    .replace(/[\u0000-\u001f\u007f<>`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 16);
  return clean || 'ACE-PILOT';
}

export function sanitizeText(raw: unknown, maxLen = 200): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, maxLen);
}

export function toInt(raw: unknown, min: number, max: number, fallback: number): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function getClientIpHash(request: Request): string {
  const fwd = request.headers.get('x-forwarded-for');
  const firstIp = fwd ? fwd.split(',')[0]?.trim() : '';
  const realIp = request.headers.get('x-real-ip')?.trim() ?? '';
  const rawIp = firstIp || realIp || 'unknown';
  return createHash('sha256').update(rawIp).digest('hex').slice(0, 20);
}

export async function checkRateLimit(
  redis: Redis,
  key: string,
  maxRequests: number,
  windowSec: number
): Promise<boolean> {
  const count = await redis.incr(key);
  if (count === 1) {
    await redis.expire(key, windowSec);
  }
  return count <= maxRequests;
}

function extractHostname(hostHeader: string | null): string {
  if (!hostHeader) return '';
  const first = hostHeader.split(',')[0]?.trim() ?? '';
  if (!first) return '';
  try {
    return new URL(`https://${first}`).hostname.toLowerCase();
  } catch {
    return first.split(':')[0]?.toLowerCase() ?? '';
  }
}

export function isAllowedOrigin(request: Request): boolean {
  const origin = request.headers.get('origin');
  if (!origin) return true;
  if (origin === 'null') return false;
  try {
    const originHost = new URL(origin).hostname.toLowerCase();
    const requestHost =
      extractHostname(request.headers.get('x-forwarded-host')) ||
      extractHostname(request.headers.get('host')) ||
      new URL(request.url).hostname.toLowerCase();
    if (originHost === requestHost) return true;
    if (
      (originHost === 'localhost' || originHost === '127.0.0.1') &&
      (requestHost === 'localhost' || requestHost === '127.0.0.1')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function jsonResponse(
  data: unknown,
  status = 200,
  cacheControl = 'no-store'
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': cacheControl,
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

/**
 * Parses JSON payloads submitted via either `fetch` (`application/json`) or
 * `navigator.sendBeacon` (`text/plain`).
 */
export async function readJsonBody<T = Record<string, unknown>>(req: Request): Promise<T | null> {
  try {
    const raw = await req.text();
    if (!raw || raw.length > 32_768) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed as T;
  } catch {
    return null;
  }
}

export function parseMaybeJson<T>(raw: unknown): T | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'object') return raw as T;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }
  return null;
}
