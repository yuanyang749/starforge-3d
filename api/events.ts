import { metric } from '@vercel/functions';
import {
  ALLOWED_EVENTS,
  ALLOWED_SHIPS,
  checkRateLimit,
  getClientIpHash,
  getRedis,
  isAllowedOrigin,
  jsonResponse,
  keyPrefix,
  readJsonBody,
  sanitizeId,
  sanitizeText,
  sanitizeToken,
  todayUtcDate,
  toInt,
  type TelemetryEventName,
} from './_lib/redis.js';

interface EventPayload {
  event?: unknown;
  pilotId?: unknown;
  sessionId?: unknown;
  device?: unknown;
  props?: Record<string, unknown>;
}

export async function POST(request: Request): Promise<Response> {
  const startedAt = performance.now();
  let outcome = 'success';
  let eventType = 'unknown';

  try {
    if (!isAllowedOrigin(request)) {
      outcome = 'forbidden';
      return jsonResponse({ ok: false, error: 'Forbidden origin' }, 403);
    }

    const body = await readJsonBody<EventPayload>(request);
    if (!body || typeof body.event !== 'string' || !ALLOWED_EVENTS.has(body.event)) {
      outcome = 'bad_request';
      return jsonResponse({ ok: false, error: 'Invalid telemetry event' }, 400);
    }

    const event = body.event as TelemetryEventName;
    eventType = event;
    const pilotId = sanitizeId(body.pilotId, 'anon_pilot');
    const device = body.device === 'mobile' ? 'mobile' : 'pc';
    const props =
      body.props && typeof body.props === 'object' && !Array.isArray(body.props)
        ? body.props
        : {};

    const redis = getRedis();
    const p = keyPrefix();
    const ipAllowed = await checkRateLimit(redis, `${p}:rl:ev_ip:${getClientIpHash(request)}`, 120, 60);
    if (!ipAllowed) {
      outcome = 'rate_limited';
      return jsonResponse({ ok: false, error: 'Too many telemetry events' }, 429);
    }
    const today = todayUtcDate();
    const dailyEvKey = `${p}:ev:daily:${today}`;
    const dailyUvKey = `${p}:uv:daily:${today}`;
    const ts = Date.now();
    const pipe = redis.pipeline();

    pipe.hincrby(`${p}:ev:total`, event, 1);
    pipe.hincrby(dailyEvKey, event, 1);
    pipe.expire(dailyEvKey, 7_776_000);
    pipe.pfadd(`${p}:uv:all`, pilotId);
    pipe.pfadd(dailyUvKey, pilotId);
    pipe.expire(dailyUvKey, 7_776_000);

    const safeProps: Record<string, string | number | boolean> = {};

    switch (event) {
      case 'boot_complete': {
        const gpuTier = sanitizeToken(props.gpu_tier ?? props.gpuTier, 'unknown', 24);
        const loadMs = toInt(props.load_ms ?? props.loadMs, 0, 120_000, 0);
        pipe.hincrby(`${p}:dim:device`, device, 1);
        pipe.hincrby(`${p}:dim:gpu`, gpuTier, 1);
        if (loadMs > 0) {
          pipe.incrby(`${p}:boot:load_ms_sum`, loadMs);
          pipe.incr(`${p}:boot:load_ms_cnt`);
        }
        safeProps.gpu_tier = gpuTier;
        safeProps.load_ms = loadMs;
        break;
      }

      case 'sortie_start': {
        const rawShip = sanitizeToken(props.ship_id ?? props.shipId, 'astra', 16);
        const shipId = ALLOWED_SHIPS.has(rawShip) ? rawShip : 'unknown';
        const mode = props.mode === 'endless' ? 'endless' : 'arcade';
        const touchMode =
          props.touch_mode === 'joystick'
            ? 'joystick'
            : props.touch_mode === 'drag'
              ? 'drag'
              : 'mouse';
        pipe.hincrby(`${p}:dim:ship`, shipId, 1);
        pipe.hincrby(`${p}:dim:mode`, mode, 1);
        pipe.hincrby(`${p}:dim:touch_mode`, touchMode, 1);
        safeProps.ship_id = shipId;
        safeProps.mode = mode;
        safeProps.touch_mode = touchMode;
        break;
      }

      case 'act_clear': {
        const act = toInt(props.act, 1, 99, 1);
        const rawShip = sanitizeToken(props.ship_id ?? props.shipId, 'astra', 16);
        const shipId = ALLOWED_SHIPS.has(rawShip) ? rawShip : 'unknown';
        const hpLeft = toInt(props.hp_left ?? props.hpLeft, 0, 1000, 0);
        pipe.hincrby(`${p}:dim:act_clear`, String(act), 1);
        safeProps.act = act;
        safeProps.ship_id = shipId;
        safeProps.hp_left = hpLeft;
        break;
      }

      case 'upgrade_pick': {
        const chipId = sanitizeToken(props.chip_id ?? props.chipId, 'unknown', 32);
        const act = toInt(props.act, 1, 99, 1);
        const wave = toInt(props.wave, 1, 999, 1);
        pipe.hincrby(`${p}:dim:chip`, chipId, 1);
        safeProps.chip_id = chipId;
        safeProps.act = act;
        safeProps.wave = wave;
        break;
      }

      case 'sortie_end': {
        const result = props.result === 'victory' ? 'victory' : 'defeat';
        const act = toInt(props.act, 1, 99, 1);
        const score = toInt(props.score, 0, 50_000_000, 0);
        const durationS = toInt(props.duration_s ?? props.durationS, 0, 36_000, 0);
        const maxCombo = Number.isFinite(Number(props.max_combo))
          ? Math.max(1, Math.min(8, Number(Number(props.max_combo).toFixed(1))))
          : 1;
        pipe.hincrby(`${p}:dim:result`, result, 1);
        if (durationS > 0) {
          pipe.incrby(`${p}:sortie:duration_sum`, durationS);
          pipe.incr(`${p}:sortie:duration_cnt`);
        }
        if (result === 'defeat') {
          pipe.hincrby(`${p}:dim:defeat_act`, String(act), 1);
        }
        safeProps.result = result;
        safeProps.act = act;
        safeProps.score = score;
        safeProps.duration_s = durationS;
        safeProps.max_combo = maxCombo;
        break;
      }

      case 'trophy_unlock': {
        const trophyId = sanitizeToken(props.trophy_id ?? props.trophyId, 'unknown', 40);
        const tier = sanitizeToken(props.tier, 'bronze', 16);
        pipe.hincrby(`${p}:dim:trophy`, trophyId, 1);
        safeProps.trophy_id = trophyId;
        safeProps.tier = tier;
        break;
      }

      case 'gfx_change': {
        const preset = sanitizeToken(props.preset, 'auto', 16);
        const avgFps = toInt(props.avg_fps ?? props.avgFps, 0, 240, 0);
        pipe.hincrby(`${p}:dim:gfx`, preset, 1);
        safeProps.preset = preset;
        safeProps.avg_fps = avgFps;
        break;
      }

      case 'client_error': {
        const screen = sanitizeToken(props.screen, 'unknown', 24);
        const message = sanitizeText(props.message, 180) || 'Unknown error';
        pipe.lpush(
          `${p}:errors:recent`,
          JSON.stringify({ ts, device, screen, message })
        );
        pipe.ltrim(`${p}:errors:recent`, 0, 99);
        safeProps.screen = screen;
        safeProps.message = message;
        break;
      }
    }

    pipe.lpush(
      `${p}:events:recent`,
      JSON.stringify({
        ts,
        event,
        device,
        pilotId: pilotId.slice(0, 12),
        props: safeProps,
      })
    );
    pipe.ltrim(`${p}:events:recent`, 0, 499);

    await pipe.exec();
    return jsonResponse({ ok: true }, 202);
  } catch (err) {
    outcome = 'error';
    console.error('[api/events] POST failed:', err);
    return jsonResponse({ ok: false, error: 'Failed to ingest telemetry event' }, 500);
  } finally {
    metric('starforge.events.ingested', 1, { outcome, event_type: eventType });
    metric('starforge.events.duration_ms', performance.now() - startedAt, { outcome });
  }
}
