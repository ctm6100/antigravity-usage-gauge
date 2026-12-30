import path from 'node:path';
import { createContextEngine } from './context-engine.js';
import { readHostTheme } from './host-theme.js';
import { createNanoBananaTracker, type NanoBananaTracker } from './nano-banana.js';
import { isQuotaFresh } from './poll-scheduler.js';
import { LocalSnapshotProvider } from './provider.js';
import { BUCKET_FIELDS, isoTimestamp, POOL_IDS, QUOTA_WINDOWS, quotaPercent } from './quota-buckets.js';
import { fetchQuota, resolveQuotaSource, type QuotaRefreshOptions } from './quota-source.js';
import type { UsageStore } from './store.js';
import type { ContextSummary, GaugeSource, NanoBananaStatus, PoolId, PoolSnapshot, StructuredGaugePayload } from './types.js';

export { fetchLiveQuotaSummary, parseQuotaSummaryResponse, type LiveQuotaOptions } from './quota-source.js';

export type HybridLiveProviderOptions = Omit<QuotaRefreshOptions, 'now'> & {
  contextReader?: () => ContextSummary | null;
  disableContext?: boolean;
  nanoBananaReader?: (now?: Date) => NanoBananaStatus | null;
  disableNanoBanana?: boolean;
};

interface ContextScope {
  context: ContextSummary | null;
  appDataDir?: string;
}

export class HybridLiveProvider extends LocalSnapshotProvider {
  private readonly liveOptions: Omit<QuotaRefreshOptions, 'now'>;
  private readonly contextEngine: ReturnType<typeof createContextEngine> | null;
  private readonly contextReader: (() => ContextSummary | null) | null;
  private readonly nanoBananaTracker: NanoBananaTracker | null;
  private readonly nanoBananaReader: ((now?: Date) => NanoBananaStatus | null) | null;
  private readonly dataDir: string;

  constructor(store: UsageStore, options: HybridLiveProviderOptions = {}) {
    super(store);
    this.dataDir = store.getDataDir();
    const { contextReader, disableContext, nanoBananaReader, disableNanoBanana, ...liveOptions } = options;
    this.liveOptions = { ...liveOptions, source: liveOptions.source ?? resolveQuotaSource() };
    if (disableContext) {
      this.contextEngine = null;
      this.contextReader = null;
    } else if (contextReader) {
      this.contextEngine = null;
      this.contextReader = contextReader;
    } else {
      this.contextEngine = createContextEngine({
        activeConversationPath: path.join(store.getDataDir(), 'active-conversation.json'),
      });
      this.contextReader = null;
    }
    if (disableNanoBanana) {
      this.nanoBananaTracker = null;
      this.nanoBananaReader = null;
    } else if (nanoBananaReader) {
      this.nanoBananaTracker = null;
      this.nanoBananaReader = nanoBananaReader;
    } else {
      this.nanoBananaTracker = createNanoBananaTracker({
        statePath: path.join(store.getDataDir(), 'nano-banana-state.json'),
      });
      this.nanoBananaReader = null;
    }
  }

  private readContextScope(): ContextScope {
    if (this.contextReader) {
      try {
        return { context: this.contextReader() };
      } catch {
        return { context: null };
      }
    }
    if (!this.contextEngine) return { context: null };
    try {
      const target = this.contextEngine.selectCurrent();
      const context = target.id ? this.contextEngine.readTarget(target) : null;
      return {
        context,
        appDataDir: context ? (target.appDataDir ?? undefined) : undefined,
      };
    } catch {
      return { context: null };
    }
  }

  private readNanoBanana(now: Date, scope: ContextScope): NanoBananaStatus | null {
    if (this.nanoBananaReader) {
      try {
        return this.nanoBananaReader(now);
      } catch {
        return null;
      }
    }
    if (!this.nanoBananaTracker) return null;
    try {
      return this.nanoBananaTracker.readCached(
        now,
        scope.context?.conversationId ?? undefined,
        scope.context?.etag,
        scope.appDataDir,
      );
    } catch {
      return null;
    }
  }

  private async readNanoBananaAsync(now: Date, scope: ContextScope): Promise<NanoBananaStatus | null> {
    if (this.nanoBananaReader) {
      try {
        return this.nanoBananaReader(now);
      } catch {
        return null;
      }
    }
    if (!this.nanoBananaTracker) return null;
    try {
      return await this.nanoBananaTracker.refreshAsync(
        now,
        scope.context?.conversationId ?? undefined,
        scope.context?.etag,
        scope.appDataDir,
      );
    } catch {
      return null;
    }
  }

  private buildCachedPayload(
    now: Date,
    precomputed?: { scope: ContextScope; nanoBanana: NanoBananaStatus | null },
  ): StructuredGaugePayload {
    const payload = this.getPayload(now);
    const poolSources = {
      gemini: payload.pools.gemini.capturedAt ? 'cached' : 'unavailable',
      claude: payload.pools.claude.capturedAt ? 'cached' : 'unavailable',
    } as const;
    const hasData = POOL_IDS.some((id) => poolSources[id] === 'cached') ||
      payload.dedicatedPools.some((pool) => pool.capturedAt);
    const scope = precomputed?.scope ?? this.readContextScope();
    const nanoBanana = precomputed ? precomputed.nanoBanana : this.readNanoBanana(now, scope);
    return {
      ...payload,
      source: hasData ? 'cached' : 'unavailable',
      poolSources,
      context: scope.context,
      nanoBanana,
      hostTheme: readHostTheme(this.dataDir),
    };
  }

  getCachedPayload(now = new Date()): StructuredGaugePayload {
    return this.buildCachedPayload(now);
  }

  async refreshFromLive(
    now = new Date(),
    options?: { minAgeMs?: number },
  ): Promise<StructuredGaugePayload> {
    const scope = this.readContextScope();
    const minAgeMs = options?.minAgeMs ?? 0;
    if (minAgeMs > 0 && isQuotaFresh(this.getPayload(now), now.getTime(), minAgeMs)) {
      const nanoBanana = await this.readNanoBananaAsync(now, scope);
      return { ...this.buildCachedPayload(now, { scope, nanoBanana }), refreshOutcome: 'fresh-skip' };
    }
    const [patch, nanoBanana] = await Promise.all([
      fetchQuota({ ...this.liveOptions, now }),
      this.readNanoBananaAsync(now, scope),
    ]);
    if (!patch) return { ...this.buildCachedPayload(now, { scope, nanoBanana }), refreshOutcome: 'failed' };

    this.updateSnapshot(patch, now);
    const payload = this.buildCachedPayload(now, { scope, nanoBanana });
    const freshBuckets: NonNullable<StructuredGaugePayload['freshBuckets']> = {};
    const poolSources: Record<PoolId, GaugeSource> = {
      gemini: payload.poolSources?.gemini ?? 'unavailable',
      claude: payload.poolSources?.claude ?? 'unavailable',
    };
    const freshWindows = (pool: Pick<PoolSnapshot, 'bucketCapturedAt'>, update?: Partial<Omit<PoolSnapshot, 'id'>>) =>
      QUOTA_WINDOWS.filter((window) => quotaPercent(update?.[BUCKET_FIELDS[window].remaining]) &&
        pool.bucketCapturedAt?.[window] === (isoTimestamp(update?.capturedAt) ?? now.toISOString()));
    for (const id of POOL_IDS) {
      const pool = payload.pools[id];
      const windows = freshWindows(pool, patch[id]);
      if (windows.length) {
        freshBuckets[id] = windows;
        poolSources[id] = Object.keys(pool.bucketCapturedAt ?? {}).length === windows.length ? 'live' : 'partial';
      }
    }
    for (const pool of payload.dedicatedPools) {
      const windows = freshWindows(pool, patch.dedicatedPools?.find(({ id }) => id === pool.id));
      if (windows.length) freshBuckets[pool.id] = windows;
    }
    if (!Object.keys(freshBuckets).length) return { ...payload, refreshOutcome: 'failed' };
    const complete = POOL_IDS.every((id) => freshBuckets[id]?.length === QUOTA_WINDOWS.length) &&
      payload.dedicatedPools.every((pool) =>
        freshBuckets[pool.id]?.length === Object.keys(pool.bucketCapturedAt ?? {}).length);
    return {
      ...payload,
      source: complete ? 'live' : 'partial',
      refreshOutcome: complete ? 'live' : 'partial',
      lastSyncedAt: now.toISOString(),
      freshBuckets,
      poolSources,
    };
  }
}
