import type { DedicatedPoolSnapshot, PoolSnapshot, StructuredGaugePayload } from './types.js';

export const DEFAULT_FRESHNESS_GUARD_MS = 45_000;
export const ACTIVE_REFRESH_MS = 60_000;
export const QUIET_REFRESH_MS = 180_000;
export const DEEP_IDLE_REFRESH_MS = 300_000;
export const QUIET_IDLE_THRESHOLD_MS = 5 * 60_000;
export const DEEP_IDLE_THRESHOLD_MS = 15 * 60_000;
export const RESET_WAKEUP_BUFFER_MS = 1_500;
export const RESET_RETRY_DELAYS_MS = [2_000, 5_000, 10_000, 20_000] as const;
export const ERROR_RETRY_DELAYS_MS = [5_000, 10_000, 20_000, 40_000] as const;
export const RESET_SYNC_WINDOW_MS = 120_000;

type QuotaPayloadLike = Pick<StructuredGaugePayload, 'pools' | 'dedicatedPools'>;

function allPools(payload: QuotaPayloadLike): Array<PoolSnapshot | DedicatedPoolSnapshot> {
  return [payload.pools.gemini, payload.pools.claude, ...(payload.dedicatedPools ?? [])];
}

function parseMs(value: string | null | undefined): number {
  if (!value) return 0;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

export function bucketCapturedMs(pool: PoolSnapshot | DedicatedPoolSnapshot, window: 'weekly' | 'fiveHour'): number {
  return parseMs(pool.bucketCapturedAt ? pool.bucketCapturedAt[window] : pool.capturedAt);
}

export function latestQuotaCapturedMs(payload: QuotaPayloadLike): number {
  let latest = 0;
  for (const pool of allPools(payload)) {
    for (const window of ['weekly', 'fiveHour'] as const) {
      if ((window === 'weekly' ? pool.weeklyLeft : pool.fiveHourLeft) === null) continue;
      const cap = bucketCapturedMs(pool, window);
      if (cap > latest) latest = cap;
    }
  }
  return latest;
}

export function earliestFutureResetMs(payload: QuotaPayloadLike, nowMs: number): number | null {
  let earliest: number | null = null;
  for (const pool of allPools(payload)) {
    if (pool.weeklyLeft !== null) {
      const weeklyReset = parseMs(pool.resetAt);
      if (weeklyReset > nowMs && (earliest === null || weeklyReset < earliest)) {
        earliest = weeklyReset;
      }
    }
    if (pool.fiveHourLeft !== null && pool.fiveHourLeft < 100) {
      const fiveHourReset = parseMs(pool.fiveHourResetAt);
      if (fiveHourReset > nowMs && (earliest === null || fiveHourReset < earliest)) {
        earliest = fiveHourReset;
      }
    }
  }
  return earliest;
}

export function pendingResetSignature(payload: QuotaPayloadLike, nowMs: number): string {
  const keys: string[] = [];
  for (const pool of allPools(payload)) {
    if (pool.weeklyLeft !== null) {
      const weeklyReset = parseMs(pool.resetAt);
      const weeklyCaptured = bucketCapturedMs(pool, 'weekly');
      if (weeklyReset > 0 && weeklyReset <= nowMs && (weeklyCaptured < weeklyReset || weeklyCaptured > nowMs)) {
        keys.push(`${pool.id}:weekly:${pool.resetAt}`);
      }
    }
    if (pool.fiveHourLeft !== null && pool.fiveHourLeft < 100) {
      const fiveHourReset = parseMs(pool.fiveHourResetAt);
      const fiveHourCaptured = bucketCapturedMs(pool, 'fiveHour');
      if (fiveHourReset > 0 && fiveHourReset <= nowMs && (fiveHourCaptured < fiveHourReset || fiveHourCaptured > nowMs)) {
        keys.push(`${pool.id}:fiveHour:${pool.fiveHourResetAt}`);
      }
    }
  }
  return keys.join('|');
}

export function hasResetPassedSinceCapture(payload: QuotaPayloadLike, nowMs: number): boolean {
  return pendingResetSignature(payload, nowMs) !== '';
}

export function isQuotaFresh(payload: QuotaPayloadLike, nowMs: number, maxAgeMs: number): boolean {
  if (maxAgeMs <= 0) return false;
  if (hasResetPassedSinceCapture(payload, nowMs)) return false;
  let populated = false;
  for (const pool of allPools(payload)) {
    for (const window of ['weekly', 'fiveHour'] as const) {
      if ((window === 'weekly' ? pool.weeklyLeft : pool.fiveHourLeft) === null) continue;
      populated = true;
      const capturedMs = bucketCapturedMs(pool, window);
      if (!(capturedMs > 0 && capturedMs <= nowMs && nowMs - capturedMs < maxAgeMs)) return false;
    }
  }
  return populated;
}

export function nextLiveRefreshDelayMs(opts: {
  hidden?: boolean;
  paused?: boolean;
  idleMs: number;
  nextResetAtMs?: number | null;
  nowMs?: number;
  resetPending?: boolean;
  resetRetryCount?: number;
  errorPending?: boolean;
  errorRetryCount?: number;
}): number {
  if (opts.hidden || opts.paused) return 0;
  if (opts.resetPending) {
    const retryIndex = Math.max(0, opts.resetRetryCount ?? 0);
    if (retryIndex < RESET_RETRY_DELAYS_MS.length) {
      return RESET_RETRY_DELAYS_MS[retryIndex];
    }
  }
  if (opts.errorPending) {
    const retryIndex = Math.max(0, opts.errorRetryCount ?? 0);
    if (retryIndex < ERROR_RETRY_DELAYS_MS.length) return ERROR_RETRY_DELAYS_MS[retryIndex];
  }
  const base =
    opts.idleMs >= DEEP_IDLE_THRESHOLD_MS
      ? DEEP_IDLE_REFRESH_MS
      : opts.idleMs >= QUIET_IDLE_THRESHOLD_MS
        ? QUIET_REFRESH_MS
        : ACTIVE_REFRESH_MS;
  const nowMs = opts.nowMs ?? Date.now();
  if (opts.nextResetAtMs && Number.isFinite(opts.nextResetAtMs) && opts.nextResetAtMs > nowMs) {
    return Math.max(RESET_WAKEUP_BUFFER_MS, Math.min(base, opts.nextResetAtMs - nowMs + RESET_WAKEUP_BUFFER_MS));
  }
  return base;
}

export function nextOverlayPollDelayMs(opts: {
  hasDebugPort: boolean;
  hasConnectedSession: boolean;
  isOpen: boolean;
}): number {
  if (opts.isOpen) return 2_000;
  if (opts.hasConnectedSession || opts.hasDebugPort) return 10_000;
  return 30_000;
}

export function quotaPayloadSignature(
  payload: Pick<StructuredGaugePayload, 'pools' | 'dedicatedPools' | 'config' | 'source' | 'poolSources' | 'freshBuckets'>,
): string {
  const poolSig = allPools(payload).map((p) =>
    [p.id, p.capturedAt, p.weeklyLeft, p.resetAt, p.fiveHourLeft, p.fiveHourResetAt,
      p.bucketCapturedAt?.weekly, p.bucketCapturedAt?.fiveHour],
  );
  const c = payload.config;
  return JSON.stringify([
    c.workDays, c.workStartHour, c.workEndHour, c.prorateToday, c.holidays, c.colorMode,
    c.reservePct, c.fiveHourReservePct, c.showNanoBanana, poolSig,
    payload.source, payload.poolSources, payload.freshBuckets,
  ]);
}
