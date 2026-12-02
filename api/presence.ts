import { metric } from '@vercel/functions';
import {
  checkRateLimit,
  getClientIpHash,
  getRedis,
  isAllowedOrigin,
  jsonResponse,
  keyPrefix,
  readJsonBody,
  sanitizeId,
} from './_lib/redis.js';

const PRESENCE_WINDOW_MS = 65_000;

export async function POST(request: Request): Promise<Response> {
  const startedAt = performance.now();
  let outcome = 'success';

  try {
    if (!isAllowedOrigin(request)) {
      outcome = 'forbidden';
      return jsonResponse({ ok: false, error: 'Forbidden origin' }, 403);
    }

    const body = await readJsonBody<{ sessionId?: unknown }>(request);
    const sessionId = sanitizeId(body?.sessionId, '');
    if (!sessionId) {
      outcome = 'bad_request';
      return jsonResponse({ ok: false, error: 'Invalid sessionId' }, 400);
    }

    const redis = getRedis();
    const key = `${keyPrefix()}:presence:online`;
    const ipAllowed = await checkRateLimit(
      redis,
      `${keyPrefix()}:rl:pr_ip:${getClientIpHash(request)}`,
      30,
      60
    );
    if (!ipAllowed) {
      outcome = 'rate_limited';
      return jsonResponse({ ok: false, error: 'Too many presence pings' }, 429);
    }
    const now = Date.now();
    const cutoff = now - PRESENCE_WINDOW_MS;

    const pipe = redis.pipeline();
    pipe.zadd(key, { score: now, member: sessionId });
    pipe.zremrangebyscore(key, 0, cutoff);
    pipe.zcard(key);
    pipe.expire(key, 180);

    const results = await pipe.exec();
    const rawCount = Number(results?.[2] ?? 1);
    const online = Number.isFinite(rawCount) && rawCount > 0 ? rawCount : 1;

    return jsonResponse({ ok: true, online, windowSec: 65 });
  } catch (err) {
    outcome = 'error';
    console.error('[api/presence] POST failed:', err);
    return jsonResponse({ ok: false, error: 'Failed to update online presence' }, 500);
  } finally {
    metric('starforge.presence.ping', 1, { outcome, method: 'POST' });
    metric('starforge.presence.duration_ms', performance.now() - startedAt, { outcome });
  }
}

export async function GET(): Promise<Response> {
  const startedAt = performance.now();
  let outcome = 'success';

  try {
    const redis = getRedis();
    const key = `${keyPrefix()}:presence:online`;
    const cutoff = Date.now() - PRESENCE_WINDOW_MS;

    const pipe = redis.pipeline();
    pipe.zremrangebyscore(key, 0, cutoff);
    pipe.zcard(key);

    const results = await pipe.exec();
    const rawCount = Number(results?.[1] ?? 0);
    const online = Number.isFinite(rawCount) && rawCount >= 0 ? rawCount : 0;

    return jsonResponse({ ok: true, online, windowSec: 65 });
  } catch (err) {
    outcome = 'error';
    console.error('[api/presence] GET failed:', err);
    return jsonResponse({ ok: false, error: 'Failed to fetch online presence' }, 500);
  } finally {
    metric('starforge.presence.ping', 1, { outcome, method: 'GET' });
    metric('starforge.presence.duration_ms', performance.now() - startedAt, { outcome });
  }
}
