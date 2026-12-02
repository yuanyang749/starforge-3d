import { metric } from '@vercel/functions';
import type { Redis } from '@upstash/redis';
import {
  ALLOWED_SHIPS,
  checkRateLimit,
  getClientIpHash,
  getRedis,
  isAllowedOrigin,
  jsonResponse,
  keyPrefix,
  parseMaybeJson,
  readJsonBody,
  sanitizeId,
  sanitizeToken,
  toInt,
  type LeaderboardEntry,
} from './_lib/redis.js';
import { maskCallsignIfUnsafe, validateAndCleanCallsign } from './_lib/moderation.js';

interface RankedEntry extends LeaderboardEntry {
  rank: number;
}

interface SubmitScoreBody {
  pilotId?: unknown;
  callsign?: unknown;
  shipId?: unknown;
  score?: unknown;
  wave?: unknown;
  kills?: unknown;
  durationSec?: unknown;
  maxCombo?: unknown;
  device?: unknown;
}

async function fetchLeaderboardSnapshot(
  redis: Redis,
  limit: number,
  pilotId?: string
): Promise<{
  totalPlayers: number;
  entries: RankedEntry[];
  myRank: number | null;
  myEntry: RankedEntry | null;
}> {
  const p = keyPrefix();
  const scoresKey = `${p}:lb:endless:scores`;
  const metaKey = `${p}:lb:endless:meta`;

  const pipe = redis.pipeline();
  pipe.zrange(scoresKey, 0, limit - 1, { rev: true, withScores: true });
  pipe.zcard(scoresKey);
  if (pilotId) {
    pipe.zrevrank(scoresKey, pilotId);
    pipe.hget(metaKey, pilotId);
  }

  const res = await pipe.exec();
  const rawList = Array.isArray(res?.[0]) ? (res[0] as unknown[]) : [];
  const totalPlayers = Math.max(0, Number(res?.[1] ?? 0) || 0);
  const myRankZeroBased = pilotId ? (res?.[2] as number | null | undefined) : null;
  const rawMyMeta = pilotId ? parseMaybeJson<LeaderboardEntry>(res?.[3]) : null;

  const pairs: Array<{ member: string; score: number }> = [];
  for (let i = 0; i + 1 < rawList.length; i += 2) {
    const member = String(rawList[i] ?? '');
    const score = Math.max(0, Number(rawList[i + 1] ?? 0) || 0);
    if (member) pairs.push({ member, score });
  }

  let metaMap: Record<string, unknown> = {};
  if (pairs.length > 0) {
    const members = pairs.map((item) => item.member);
    const hm = await redis.hmget(metaKey, ...members);
    if (hm && typeof hm === 'object') {
      metaMap = hm as Record<string, unknown>;
    }
  }

  const entries: RankedEntry[] = pairs.map((item, idx) => {
    const meta = parseMaybeJson<LeaderboardEntry>(metaMap[item.member]);
    return {
      rank: idx + 1,
      pilotId: item.member,
      callsign: maskCallsignIfUnsafe(meta?.callsign),
      shipId: ALLOWED_SHIPS.has(String(meta?.shipId ?? '')) ? String(meta?.shipId) : 'astra',
      score: Math.max(item.score, meta?.score ?? 0),
      wave: Math.max(1, meta?.wave ?? 1),
      kills: Math.max(0, meta?.kills ?? 0),
      maxCombo: Math.max(1, meta?.maxCombo ?? 1),
      device: meta?.device === 'mobile' ? 'mobile' : 'pc',
      updatedAt: Number(meta?.updatedAt ?? 0) || 0,
    };
  });

  const myRank =
    typeof myRankZeroBased === 'number' && Number.isFinite(myRankZeroBased) && myRankZeroBased >= 0
      ? myRankZeroBased + 1
      : null;

  const myEntry: RankedEntry | null =
    myRank !== null && rawMyMeta
      ? {
          rank: myRank,
          pilotId: pilotId || rawMyMeta.pilotId,
          callsign: maskCallsignIfUnsafe(rawMyMeta.callsign),
          shipId: ALLOWED_SHIPS.has(String(rawMyMeta.shipId)) ? String(rawMyMeta.shipId) : 'astra',
          score: Math.max(0, Number(rawMyMeta.score) || 0),
          wave: Math.max(1, Number(rawMyMeta.wave) || 1),
          kills: Math.max(0, Number(rawMyMeta.kills) || 0),
          maxCombo: Math.max(1, Number(rawMyMeta.maxCombo) || 1),
          device: rawMyMeta.device === 'mobile' ? 'mobile' : 'pc',
          updatedAt: Number(rawMyMeta.updatedAt) || 0,
        }
      : null;

  return { totalPlayers, entries, myRank, myEntry };
}

export async function GET(request: Request): Promise<Response> {
  const startedAt = performance.now();
  let outcome = 'success';

  try {
    const url = new URL(request.url);
    const limit = toInt(url.searchParams.get('limit'), 1, 50, 20);
    const pilotIdParam = url.searchParams.get('pilotId');
    const pilotId = pilotIdParam ? sanitizeId(pilotIdParam, '') : '';

    const redis = getRedis();
    const snapshot = await fetchLeaderboardSnapshot(redis, limit, pilotId || undefined);

    return jsonResponse({ ok: true, ...snapshot });
  } catch (err) {
    outcome = 'error';
    console.error('[api/leaderboard] GET failed:', err);
    return jsonResponse({ ok: false, error: 'Failed to load leaderboard' }, 500);
  } finally {
    metric('starforge.leaderboard.request', 1, { outcome, method: 'GET' });
    metric('starforge.leaderboard.duration_ms', performance.now() - startedAt, {
      outcome,
      method: 'GET',
    });
  }
}

export async function POST(request: Request): Promise<Response> {
  const startedAt = performance.now();
  let outcome = 'success';

  try {
    if (!isAllowedOrigin(request)) {
      outcome = 'forbidden';
      return jsonResponse({ ok: false, error: 'Forbidden origin' }, 403);
    }

    const body = await readJsonBody<SubmitScoreBody>(request);
    if (!body) {
      outcome = 'bad_request';
      return jsonResponse({ ok: false, error: 'Invalid JSON body' }, 400);
    }

    const callsignCheck = validateAndCleanCallsign(body.callsign);
    if (!callsignCheck.ok) {
      outcome = 'bad_request';
      return jsonResponse({ ok: false, error: callsignCheck.reason, code: callsignCheck.code }, 400);
    }
    const callsign = callsignCheck.value;

    const pilotId = sanitizeId(body.pilotId, '');
    const shipId = sanitizeToken(body.shipId, '', 16);
    const score = toInt(body.score, -1, 100_000_000, -1);
    const wave = toInt(body.wave, -1, 10_000, -1);
    const kills = toInt(body.kills, 0, 100_000, 0);
    const durationSec = Number(body.durationSec ?? 0);
    const rawCombo = Number(body.maxCombo ?? 1);
    const maxCombo = Number.isFinite(rawCombo) ? Math.max(1, Math.min(8, Number(rawCombo.toFixed(1)))) : 1;
    const device = body.device === 'mobile' ? 'mobile' : 'pc';

    if (
      !pilotId ||
      !ALLOWED_SHIPS.has(shipId) ||
      score < 100 ||
      score > 50_000_000 ||
      wave < 1 ||
      wave > 999 ||
      !Number.isFinite(durationSec) ||
      durationSec < 1
    ) {
      outcome = 'bad_request';
      return jsonResponse({ ok: false, error: 'Invalid endless run submission' }, 400);
    }

    const maxPlausibleScore = Math.max(120_000, durationSec * 8_000 + wave * 60_000);
    const maxPlausibleKills = Math.max(50, durationSec * 15 + wave * 45);
    const maxPlausibleWave = Math.max(12, Math.ceil(durationSec / 5) + 5);
    if (
      durationSec < 3 ||
      score > maxPlausibleScore ||
      kills > maxPlausibleKills ||
      wave > maxPlausibleWave
    ) {
      outcome = 'bad_request';
      return jsonResponse({ ok: false, error: '战绩数据校验异常，请正常游戏后提交' }, 400);
    }

    const redis = getRedis();
    const p = keyPrefix();
    const ipHash = getClientIpHash(request);
    const ipAllowed = await checkRateLimit(redis, `${p}:rl:lb_ip:${ipHash}`, 6, 60);
    if (!ipAllowed) {
      outcome = 'rate_limited';
      return jsonResponse({ ok: false, error: '请求过于频繁，请 1 分钟后再试' }, 429);
    }

    const rlKey = `${p}:rl:lb:${pilotId}`;
    const allowed = await redis.set(rlKey, '1', { nx: true, ex: 3 });
    if (allowed !== 'OK') {
      outcome = 'rate_limited';
      return jsonResponse({ ok: false, error: '提交过于频繁，请 3 秒后再试' }, 429);
    }

    const scoresKey = `${p}:lb:endless:scores`;
    const metaKey = `${p}:lb:endless:meta`;

    const [prevScoreRaw, prevMetaRaw] = await Promise.all([
      redis.zscore(scoresKey, pilotId),
      redis.hget(metaKey, pilotId),
    ]);
    const prevScore =
      prevScoreRaw !== null && prevScoreRaw !== undefined ? Number(prevScoreRaw) : null;
    const prevMeta = parseMaybeJson<LeaderboardEntry>(prevMetaRaw);

    let improved = false;
    let bestScore = prevScore ?? score;

    if (prevScore === null || score > prevScore) {
      improved = true;
      bestScore = score;
      const entry: LeaderboardEntry = {
        pilotId,
        callsign,
        shipId,
        score,
        wave,
        kills,
        maxCombo,
        device,
        updatedAt: Date.now(),
      };
      const pipe = redis.pipeline();
      pipe.zadd(scoresKey, { score, member: pilotId });
      pipe.hset(metaKey, { [pilotId]: JSON.stringify(entry) });
      await pipe.exec();
    } else if (prevMeta && prevMeta.callsign !== callsign) {
      // Allow callsign rename without lowering high score
      await redis.hset(metaKey, {
        [pilotId]: JSON.stringify({ ...prevMeta, callsign }),
      });
    }

    const snapshot = await fetchLeaderboardSnapshot(redis, 20, pilotId);

    return jsonResponse({
      ok: true,
      improved,
      rank: snapshot.myRank,
      bestScore,
      totalPlayers: snapshot.totalPlayers,
      entries: snapshot.entries,
      myEntry: snapshot.myEntry,
    });
  } catch (err) {
    outcome = 'error';
    console.error('[api/leaderboard] POST failed:', err);
    return jsonResponse({ ok: false, error: 'Failed to submit leaderboard score' }, 500);
  } finally {
    metric('starforge.leaderboard.request', 1, { outcome, method: 'POST' });
    metric('starforge.leaderboard.duration_ms', performance.now() - startedAt, {
      outcome,
      method: 'POST',
    });
  }
}
