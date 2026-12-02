import { metric } from '@vercel/functions';
import {
  getRedis,
  jsonResponse,
  keyPrefix,
  parseMaybeJson,
  todayUtcDate,
} from './_lib/redis.js';

function normalizeNumRecord(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const n = Number(v);
    if (Number.isFinite(n)) out[k] = n;
  }
  return out;
}

export async function GET(request: Request): Promise<Response> {
  const startedAt = performance.now();
  let outcome = 'success';

  try {
    const requiredKey = process.env.STATS_API_KEY;
    if (!requiredKey) {
      if (process.env.VERCEL_ENV) {
        outcome = 'forbidden';
        return jsonResponse({ ok: false, error: 'Stats endpoint disabled' }, 403);
      }
    } else {
      const url = new URL(request.url);
      const queryKey = url.searchParams.get('key');
      const authHeader = request.headers.get('authorization');
      if (queryKey !== requiredKey && authHeader !== `Bearer ${requiredKey}`) {
        outcome = 'unauthorized';
        return jsonResponse({ ok: false, error: 'Unauthorized' }, 401);
      }
    }

    const redis = getRedis();
    const p = keyPrefix();
    const today = todayUtcDate();
    const presenceKey = `${p}:presence:online`;
    const cutoff = Date.now() - 65_000;

    const pipe = redis.pipeline();
    pipe.zremrangebyscore(presenceKey, 0, cutoff); // 0
    pipe.zcard(presenceKey); // 1
    pipe.pfcount(`${p}:uv:all`); // 2
    pipe.pfcount(`${p}:uv:daily:${today}`); // 3
    pipe.hgetall(`${p}:ev:total`); // 4
    pipe.hgetall(`${p}:ev:daily:${today}`); // 5
    pipe.hgetall(`${p}:dim:device`); // 6
    pipe.hgetall(`${p}:dim:gpu`); // 7
    pipe.hgetall(`${p}:dim:ship`); // 8
    pipe.hgetall(`${p}:dim:mode`); // 9
    pipe.hgetall(`${p}:dim:touch_mode`); // 10
    pipe.hgetall(`${p}:dim:act_clear`); // 11
    pipe.hgetall(`${p}:dim:chip`); // 12
    pipe.hgetall(`${p}:dim:result`); // 13
    pipe.hgetall(`${p}:dim:defeat_act`); // 14
    pipe.hgetall(`${p}:dim:trophy`); // 15
    pipe.hgetall(`${p}:dim:gfx`); // 16
    pipe.get(`${p}:boot:load_ms_sum`); // 17
    pipe.get(`${p}:boot:load_ms_cnt`); // 18
    pipe.get(`${p}:sortie:duration_sum`); // 19
    pipe.get(`${p}:sortie:duration_cnt`); // 20
    pipe.zcard(`${p}:lb:endless:scores`); // 21
    pipe.lrange(`${p}:events:recent`, 0, 19); // 22
    pipe.lrange(`${p}:errors:recent`, 0, 9); // 23

    const r = await pipe.exec();

    const bootSum = Number(r?.[17] ?? 0) || 0;
    const bootCnt = Number(r?.[18] ?? 0) || 0;
    const durSum = Number(r?.[19] ?? 0) || 0;
    const durCnt = Number(r?.[20] ?? 0) || 0;

    const rawEvents = Array.isArray(r?.[22]) ? (r[22] as unknown[]) : [];
    const rawErrors = Array.isArray(r?.[23]) ? (r[23] as unknown[]) : [];

    return jsonResponse({
      ok: true,
      date: today,
      onlineNow: Math.max(0, Number(r?.[1] ?? 0) || 0),
      uv: {
        all: Math.max(0, Number(r?.[2] ?? 0) || 0),
        today: Math.max(0, Number(r?.[3] ?? 0) || 0),
      },
      eventsTotal: normalizeNumRecord(r?.[4]),
      eventsToday: normalizeNumRecord(r?.[5]),
      dimensions: {
        devices: normalizeNumRecord(r?.[6]),
        gpuTiers: normalizeNumRecord(r?.[7]),
        ships: normalizeNumRecord(r?.[8]),
        modes: normalizeNumRecord(r?.[9]),
        touchModes: normalizeNumRecord(r?.[10]),
        actClears: normalizeNumRecord(r?.[11]),
        chips: normalizeNumRecord(r?.[12]),
        results: normalizeNumRecord(r?.[13]),
        defeatActs: normalizeNumRecord(r?.[14]),
        trophies: normalizeNumRecord(r?.[15]),
        gfxPresets: normalizeNumRecord(r?.[16]),
      },
      averages: {
        bootLoadMs: bootCnt > 0 ? Math.round(bootSum / bootCnt) : 0,
        sortieDurationSec: durCnt > 0 ? Math.round(durSum / durCnt) : 0,
      },
      leaderboardPlayers: Math.max(0, Number(r?.[21] ?? 0) || 0),
      recentEvents: rawEvents.map((item) => parseMaybeJson<Record<string, unknown>>(item)).filter(Boolean),
      recentErrors: rawErrors.map((item) => parseMaybeJson<Record<string, unknown>>(item)).filter(Boolean),
    });
  } catch (err) {
    outcome = 'error';
    console.error('[api/stats] GET failed:', err);
    return jsonResponse({ ok: false, error: 'Failed to read telemetry stats' }, 500);
  } finally {
    metric('starforge.stats.query', 1, { outcome });
    metric('starforge.stats.duration_ms', performance.now() - startedAt, { outcome });
  }
}
