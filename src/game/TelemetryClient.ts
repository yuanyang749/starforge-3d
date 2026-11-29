import type { SaveStore } from './SaveStore';

export type TelemetryEventName =
  | 'boot_complete'
  | 'sortie_start'
  | 'act_clear'
  | 'upgrade_pick'
  | 'sortie_end'
  | 'trophy_unlock'
  | 'gfx_change'
  | 'client_error';

export type TelemetryDeviceType = 'pc' | 'mobile';

export interface LeaderboardEntryDto {
  rank: number;
  pilotId: string;
  callsign: string;
  shipId: string;
  score: number;
  wave: number;
  kills: number;
  maxCombo: number;
  device: TelemetryDeviceType;
  updatedAt: number;
}

export interface LeaderboardListResponse {
  ok: boolean;
  totalPlayers: number;
  entries: LeaderboardEntryDto[];
  myRank: number | null;
  myEntry: LeaderboardEntryDto | null;
}

export interface LeaderboardSubmitResponse {
  ok: boolean;
  improved?: boolean;
  rank?: number | null;
  bestScore?: number;
  totalPlayers?: number;
  entries?: LeaderboardEntryDto[];
  myEntry?: LeaderboardEntryDto | null;
  error?: string;
}

export interface TrackedEventRecord {
  event: TelemetryEventName;
  device: TelemetryDeviceType;
  props: Record<string, string | number | boolean>;
  ts: number;
}

function generateSessionId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `s_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
    }
  } catch {
    // Fallback below
  }
  const rand = (Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2)).slice(0, 14);
  return `s_${rand}`;
}

export class TelemetryClient {
  private readonly pilotId: string;
  private readonly sessionId: string;
  private readonly getDevice: () => TelemetryDeviceType;

  private onlineCount: number | null = null;
  private emittedCount = 0;
  private clientErrorCount = 0;
  private readonly seenErrorMessages = new Set<string>();
  private readonly recentEvents: TrackedEventRecord[] = [];
  private presenceTimer: number | null = null;
  private lastPresenceAt = 0;
  private presenceCallback: ((count: number | null) => void) | null = null;
  private visibilityListenerBound = false;

  constructor(opts: { save: SaveStore; getDevice: () => TelemetryDeviceType }) {
    this.pilotId = opts.save.getPilotId();
    this.sessionId = generateSessionId();
    this.getDevice = opts.getDevice;
  }

  getPilotId(): string {
    return this.pilotId;
  }

  getOnlineCount(): number | null {
    return this.onlineCount;
  }

  track(
    event: TelemetryEventName,
    props: Record<string, string | number | boolean> = {}
  ): void {
    const device = this.getDevice();
    this.emittedCount += 1;
    this.recentEvents.push({ event, device, props, ts: Date.now() });
    if (this.recentEvents.length > 20) {
      this.recentEvents.shift();
    }

    const payload = JSON.stringify({
      event,
      pilotId: this.pilotId,
      sessionId: this.sessionId,
      device,
      props,
    });

    try {
      if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
        const queued = navigator.sendBeacon(
          '/api/events',
          new Blob([payload], { type: 'text/plain' })
        );
        if (queued) return;
      }
      if (typeof fetch === 'function') {
        void fetch('/api/events', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: payload,
          keepalive: true,
        }).catch(() => undefined);
      }
    } catch {
      // Never block rendering or throw errors when analytics network fails
    }
  }

  installGlobalErrorTracking(getScreen: () => string): void {
    if (typeof window === 'undefined') return;

    const recordError = (rawMessage: unknown): void => {
      if (this.clientErrorCount >= 5) return;
      const msg = String(rawMessage || 'Unknown client error').trim().slice(0, 180);
      if (!msg || this.seenErrorMessages.has(msg)) return;
      this.seenErrorMessages.add(msg);
      this.clientErrorCount += 1;
      this.track('client_error', {
        screen: getScreen(),
        message: msg,
      });
    };

    window.addEventListener('error', (ev) => {
      recordError(ev.error?.message || ev.message || 'Window error');
    });

    window.addEventListener('unhandledrejection', (ev) => {
      const reason = ev.reason as { message?: string } | string | undefined;
      const msg =
        typeof reason === 'object' && reason?.message
          ? reason.message
          : String(reason || 'Unhandled promise rejection');
      recordError(msg);
    });
  }

  startPresence(onOnlineUpdate: (count: number | null) => void): void {
    this.presenceCallback = onOnlineUpdate;
    if (typeof window === 'undefined') return;

    void this.pingPresence();

    if (this.presenceTimer === null) {
      this.presenceTimer = window.setInterval(() => {
        if (document.visibilityState === 'visible') {
          void this.pingPresence();
        }
      }, 30_000);
    }

    if (!this.visibilityListenerBound) {
      this.visibilityListenerBound = true;
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && Date.now() - this.lastPresenceAt > 20_000) {
          void this.pingPresence();
        }
      });
    }
  }

  async pingPresence(): Promise<number | null> {
    this.lastPresenceAt = Date.now();
    try {
      const res = await fetch('/api/presence', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: this.sessionId }),
      });
      if (!res.ok) return this.onlineCount;
      const data = (await res.json()) as { ok?: boolean; online?: number };
      if (data.ok && typeof data.online === 'number' && Number.isFinite(data.online)) {
        this.onlineCount = Math.max(1, Math.round(data.online));
        this.presenceCallback?.(this.onlineCount);
      }
      return this.onlineCount;
    } catch {
      return this.onlineCount;
    }
  }

  async fetchLeaderboard(limit = 20): Promise<LeaderboardListResponse | null> {
    try {
      const url = `/api/leaderboard?limit=${encodeURIComponent(String(limit))}&pilotId=${encodeURIComponent(this.pilotId)}`;
      const res = await fetch(url, { cache: 'no-store' });
      if (!res.ok) return null;
      const data = (await res.json()) as LeaderboardListResponse;
      return data.ok ? data : null;
    } catch {
      return null;
    }
  }

  async submitEndlessScore(payload: {
    callsign: string;
    shipId: string;
    score: number;
    wave: number;
    kills: number;
    durationSec: number;
    maxCombo: number;
  }): Promise<LeaderboardSubmitResponse> {
    try {
      const res = await fetch('/api/leaderboard', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pilotId: this.pilotId,
          callsign: payload.callsign,
          shipId: payload.shipId,
          score: Math.round(payload.score),
          wave: Math.max(1, Math.round(payload.wave)),
          kills: Math.max(0, Math.round(payload.kills)),
          durationSec: Math.max(1, Number(payload.durationSec.toFixed(1))),
          maxCombo: Math.max(1, Number(payload.maxCombo.toFixed(1))),
          device: this.getDevice(),
        }),
      });
      const data = (await res.json()) as LeaderboardSubmitResponse;
      if (!res.ok) {
        return {
          ok: false,
          error: data?.error || `上传失败 (${res.status})`,
        };
      }
      return data;
    } catch {
      return {
        ok: false,
        error: '网络异常，请稍后重试',
      };
    }
  }

  getSnapshot(): {
    pilotId: string;
    sessionId: string;
    onlineCount: number | null;
    emittedCount: number;
    recentEvents: TrackedEventRecord[];
  } {
    return {
      pilotId: this.pilotId,
      sessionId: this.sessionId,
      onlineCount: this.onlineCount,
      emittedCount: this.emittedCount,
      recentEvents: [...this.recentEvents],
    };
  }
}
