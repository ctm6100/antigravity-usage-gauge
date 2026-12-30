import {
  DEFAULT_FRESHNESS_GUARD_MS,
  RESET_RETRY_DELAYS_MS,
  RESET_WAKEUP_BUFFER_MS,
  bucketCapturedMs,
} from '../core/poll-scheduler.js';
import type { QuotaWindow } from '../core/quota-buckets.js';
import type { DedicatedPoolSnapshot, PoolSnapshot, StructuredGaugePayload } from '../core/types.js';

type Pool = PoolSnapshot | DedicatedPoolSnapshot;
type QuotaStatus = Pick<StructuredGaugePayload, 'now' | 'source' | 'poolSources' | 'freshBuckets'>;

export function escapeAttribute(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

export function captureAge(pool: Pool, window: QuotaWindow, nowMs: number): string {
  const captured = bucketCapturedMs(pool, window);
  return captured > 0 && captured <= nowMs
    ? `${Math.floor((nowMs - captured) / 1000)}s ago · ${new Date(captured).toISOString()}`
    : 'Capture time unavailable';
}

export interface QuotaUiStatus {
  checkingPools?: readonly string[];
  resetRetryCount?: number;
  retryAtMs?: number;
  interactive?: boolean;
  restored?: ReadonlyMap<string, number>;
  deltas?: ReadonlyMap<string, { left: number; until: number }>;
}

export function bucketView(pool: Pool, window: QuotaWindow, payload: QuotaStatus, ui: QuotaUiStatus = {}, nowMs = Date.parse(payload.now)) {
  const value = window === 'weekly' ? pool.weeklyLeft : pool.fiveHourLeft;
  const reset = Date.parse((window === 'weekly' ? pool.resetAt : pool.fiveHourResetAt) ?? '');
  const capture = bucketCapturedMs(pool, window);
  const expired = value !== null && (window === 'weekly' || value < 100) &&
    reset > 0 && reset <= nowMs && (capture < reset || capture > nowMs);
  const source = pool.id === 'gemini' || pool.id === 'claude' ? payload.poolSources?.[pool.id] : payload.source;
  const live = payload.freshBuckets?.[pool.id]?.includes(window) ?? source === 'live';
  const saved = value !== null && (!live || expired || !(capture > 0 && capture <= nowMs && nowMs - capture < DEFAULT_FRESHNESS_GUARD_MS));
  const key = `${pool.id}:${window}`;
  let resetLabel = '';
  let action = false;
  if (expired) {
    if (ui.checkingPools?.includes(pool.id)) resetLabel = 'Checking reset…';
    else if ((ui.resetRetryCount ?? 0) >= RESET_RETRY_DELAYS_MS.length) {
      resetLabel = ui.interactive === false ? 'Reset unconfirmed' : 'Reset unconfirmed · check now';
      action = Boolean(ui.interactive);
    } else if ((ui.resetRetryCount ?? 0) === 0 || nowMs - reset < RESET_WAKEUP_BUFFER_MS || !ui.retryAtMs) {
      resetLabel = 'Reset due · awaiting confirmation';
    } else {
      resetLabel = `Not confirmed · retrying in ${Math.max(0, Math.ceil((ui.retryAtMs - nowMs) / 1000))}s`;
    }
  } else if ((ui.restored?.get(key) ?? 0) > nowMs) resetLabel = 'Quota restored';
  return { expired, saved, resetLabel, action, age: captureAge(pool, window, nowMs), key };
}

export function renderBucketQualifier(pool: Pool, window: QuotaWindow, payload: QuotaStatus, ui: QuotaUiStatus = {}, colorMode = 'remaining'): string {
  const nowMs = Date.parse(payload.now) || Date.now();
  const view = bucketView(pool, window, payload, ui, nowMs);
  const delta = ui.deltas?.get(view.key);
  const used = colorMode === 'used';
  const change = delta ? Math.round(used ? -delta.left : delta.left) : 0;
  const value = window === 'weekly' ? pool.weeklyLeft : pool.fiveHourLeft;
  return `${value !== null ? `<small class="saved-qualifier" data-saved-pool="${pool.id}" data-saved-window="${window}" title="${escapeAttribute(view.age)}"${view.saved ? '' : ' hidden'}>Saved</small>` : ''}
    ${view.expired ? '<small class="before-reset">Before reset</small>' : ''}
    ${delta && delta.until > nowMs && change !== 0 ? `<small class="quota-delta" data-delta-until="${delta.until}">${change > 0 ? '+' : '−'}${Math.abs(change)}% ${used ? 'used' : 'left'}</small>` : ''}`;
}

export function renderResetStatus(pool: Pool, window: QuotaWindow, payload: QuotaStatus, ui: QuotaUiStatus = {}): string {
  const view = bucketView(pool, window, payload, ui, Date.parse(payload.now) || Date.now());
  return `<span class="reset-status" data-reset-pool="${pool.id}" data-reset-window="${window}">
    <span class="reset-status-text">${view.resetLabel}</span><button class="inline-retry" type="button" data-retry-now${view.action ? '' : ' hidden'}>Check now</button>
  </span>`;
}

function pools(payload: StructuredGaugePayload): Pool[] {
  return [payload.pools.gemini, payload.pools.claude, ...payload.dedicatedPools];
}

function valueSignature(payload: StructuredGaugePayload): string {
  return JSON.stringify(pools(payload).map((p) => [p.id, p.weeklyLeft, p.resetAt, p.fiveHourLeft, p.fiveHourResetAt]));
}

export class RefreshStatus {
  checking = false;
  manual = false;
  startedMs = 0;
  error = '';
  errorRetryCount = 0;
  outcome: StructuredGaugePayload['refreshOutcome'];
  checkedUntil = 0;
  nextCheckAtMs = 0;
  retryKind: 'reset' | 'error' | 'normal' = 'normal';
  checkingPools: string[] = [];
  restored = new Map<string, number>();
  deltas = new Map<string, { left: number; until: number }>();

  get errorPending(): boolean { return this.outcome === 'failed'; }

  begin(payload: StructuredGaugePayload | null, manual: boolean) {
    this.checking = true;
    this.manual = manual;
    this.startedMs = Date.now();
    this.nextCheckAtMs = 0;
    this.checkingPools = payload ? pools(payload).map((p) => p.id) : ['gemini', 'claude'];
  }

  acknowledge() { this.manual = true; }

  resetRetries() {
    this.errorRetryCount = 0;
    this.nextCheckAtMs = 0;
  }

  accept(previous: StructuredGaugePayload | null, next: StructuredGaugePayload) {
    const nowMs = Date.now();
    this.outcome = next.refreshOutcome ?? (next.source === 'live' ? 'live' : next.source === 'partial' ? 'partial' : 'failed');
    this.error = this.outcome === 'failed' ? 'No fresh quota buckets were returned.' : '';
    if (this.outcome !== 'failed') this.errorRetryCount = 0;
    this.checkedUntil = previous && (this.outcome === 'live' || this.outcome === 'fresh-skip') &&
      valueSignature(previous) === valueSignature(next) ? nowMs + 3_000 : 0;
    if (previous && (this.outcome === 'live' || this.outcome === 'partial')) {
      for (const pool of pools(next)) {
        const old = pools(previous).find((p) => p.id === pool.id);
        if (!old) continue;
        for (const window of next.freshBuckets?.[pool.id] ?? []) {
          const key = `${pool.id}:${window}`;
          const wasDue = bucketView(old, window, previous, {}, nowMs).expired;
          if (wasDue && !bucketView(pool, window, next, {}, nowMs).expired) {
            this.restored.set(key, nowMs + 4_000);
          } else {
            const oldReset = window === 'weekly' ? old.resetAt : old.fiveHourResetAt;
            const newReset = window === 'weekly' ? pool.resetAt : pool.fiveHourResetAt;
            const oldValue = window === 'weekly' ? old.weeklyLeft : old.fiveHourLeft;
            const newValue = window === 'weekly' ? pool.weeklyLeft : pool.fiveHourLeft;
            if (oldReset === newReset && oldValue !== null && newValue !== null && oldValue !== newValue) {
              this.deltas.set(key, { left: newValue - oldValue, until: nowMs + 4_000 });
            }
          }
        }
      }
    }
  }

  fail(error: unknown) {
    this.outcome = 'failed';
    this.checkedUntil = 0;
    this.error = error instanceof Error ? error.message : String(error);
  }

  finish() {
    this.checking = false;
    this.manual = false;
    this.checkingPools = [];
  }

  schedule(delay: number, kind: 'reset' | 'error' | 'normal', nowMs: number): number {
    if (this.retryKind === kind && this.nextCheckAtMs) {
      delay = Math.max(1, Math.min(delay, this.nextCheckAtMs - nowMs));
    }
    this.retryKind = kind;
    this.nextCheckAtMs = nowMs + delay;
    return delay;
  }

  ui(resetRetryCount: number, interactive = true): QuotaUiStatus {
    return { checkingPools: this.checkingPools, resetRetryCount,
      retryAtMs: this.nextCheckAtMs, interactive, restored: this.restored, deltas: this.deltas };
  }

  text(payload: StructuredGaugePayload | null, nowMs = Date.now()): string {
    if (this.checking && nowMs - this.startedMs > 1_200) return 'Taking longer than usual…';
    if (this.checking && this.manual) return 'Checking quota…';
    if (this.errorPending) {
      return this.nextCheckAtMs && this.retryKind !== 'normal'
        ? `Couldn't update · retrying in ${Math.max(0, Math.ceil((this.nextCheckAtMs - nowMs) / 1000))}s`
        : "Couldn't update · showing saved quota";
    }
    if (this.outcome === 'partial') return 'Some limits not updated';
    if (this.checkedUntil > nowMs) return 'Checked · no change';
    let captured = 0;
    if (payload) for (const pool of pools(payload)) {
      for (const window of ['weekly', 'fiveHour'] as const) {
        if ((window === 'weekly' ? pool.weeklyLeft : pool.fiveHourLeft) === null) continue;
        const cap = bucketCapturedMs(pool, window);
        if (cap <= nowMs) captured = Math.max(captured, cap);
      }
    }
    if (!captured) return 'No confirmed update';
    const seconds = Math.floor((nowMs - captured) / 1000);
    return `Updated ${seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m`} ago`;
  }

  detail(payload: StructuredGaugePayload | null, nowMs = Date.now()): string {
    const ages = payload ? pools(payload).flatMap((pool) => (['weekly', 'fiveHour'] as const)
      .filter((window) => (window === 'weekly' ? pool.weeklyLeft : pool.fiveHourLeft) !== null)
      .map((window) => `${pool.name} ${window === 'weekly' ? '7d' : '5h'}: ${captureAge(pool, window, nowMs)}`)) : [];
    const cadence = this.nextCheckAtMs
      ? `Next ${this.retryKind === 'normal' ? 'check' : 'retry'}: ${new Date(this.nextCheckAtMs).toLocaleTimeString()} (${Math.max(0, Math.ceil((this.nextCheckAtMs - nowMs) / 1000))}s)`
      : this.checking ? 'Check in progress' : 'Checks paused';
    return [...ages, cadence, this.error].filter(Boolean).join('\n');
  }

  render(payload: StructuredGaugePayload | null): string {
    return `<span class="freshness-status" title="${escapeAttribute(this.detail(payload))}" aria-live="polite">
      <span class="freshness-text">${escapeAttribute(this.text(payload))}</span>
      <button class="inline-retry" type="button" data-retry-now${this.errorPending && !this.checking ? '' : ' hidden'}>Retry now</button>
    </span>`;
  }

  tick(root: ParentNode, payload: StructuredGaugePayload | null, ui: QuotaUiStatus) {
    const nowMs = Date.now();
    root.querySelectorAll<HTMLElement>('.freshness-status').forEach((el) => {
      el.title = this.detail(payload, nowMs);
      const label = el.querySelector('.freshness-text');
      if (label) label.textContent = this.text(payload, nowMs);
    });
    root.querySelectorAll<HTMLElement>('[data-delta-until]').forEach((el) => {
      el.hidden = Number(el.dataset.deltaUntil) <= nowMs;
    });
    if (!payload) return;
    root.querySelectorAll<HTMLElement>('[data-saved-pool]').forEach((el) => {
      const pool = pools(payload).find((p) => p.id === el.dataset.savedPool);
      const window = el.dataset.savedWindow;
      if (!pool || (window !== 'weekly' && window !== 'fiveHour')) return;
      const view = bucketView(pool, window, payload, ui, nowMs);
      el.hidden = !view.saved;
      el.title = view.age;
    });
    root.querySelectorAll<HTMLElement>('[data-reset-pool]').forEach((el) => {
      const pool = pools(payload).find((p) => p.id === el.dataset.resetPool);
      const window = el.dataset.resetWindow;
      if (!pool || (window !== 'weekly' && window !== 'fiveHour')) return;
      const view = bucketView(pool, window, payload, ui, nowMs);
      const label = el.querySelector('.reset-status-text');
      if (label) label.textContent = view.resetLabel;
      const button = el.querySelector<HTMLButtonElement>('[data-retry-now]');
      if (button) button.hidden = !view.action;
    });
  }
}
