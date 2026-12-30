import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { HybridLiveProvider } from '../src/core/live-provider.js';
import {
  ACTIVE_REFRESH_MS,
  DEEP_IDLE_REFRESH_MS,
  DEEP_IDLE_THRESHOLD_MS,
  ERROR_RETRY_DELAYS_MS,
  QUIET_IDLE_THRESHOLD_MS,
  QUIET_REFRESH_MS,
  RESET_RETRY_DELAYS_MS,
  RESET_WAKEUP_BUFFER_MS,
  earliestFutureResetMs,
  hasResetPassedSinceCapture,
  isQuotaFresh,
  nextLiveRefreshDelayMs,
  nextOverlayPollDelayMs,
  pendingResetSignature,
  quotaPayloadSignature,
} from '../src/core/poll-scheduler.js';
import { DEFAULT_CONFIG, UsageStore } from '../src/core/store.js';
import { installFakeAgy, usageResponse } from './agy-fixture.js';

const execFileAsync = promisify(execFile);

test('nextLiveRefreshDelayMs pauses when hidden/paused, backs off when idle, and wakes at imminent reset', () => {
  const nowMs = Date.parse('2026-12-30T10:00:00.000Z');
  assert.equal(nextLiveRefreshDelayMs({ hidden: true, idleMs: 0, nowMs }), 0);
  assert.equal(nextLiveRefreshDelayMs({ paused: true, idleMs: 0, nowMs }), 0);
  assert.equal(nextLiveRefreshDelayMs({ idleMs: 0, nowMs }), ACTIVE_REFRESH_MS);
  assert.equal(nextLiveRefreshDelayMs({ idleMs: QUIET_IDLE_THRESHOLD_MS, nowMs }), QUIET_REFRESH_MS);
  assert.equal(nextLiveRefreshDelayMs({ idleMs: DEEP_IDLE_THRESHOLD_MS, nowMs }), DEEP_IDLE_REFRESH_MS);

  const imminent = nowMs + 12_000;
  assert.equal(nextLiveRefreshDelayMs({ idleMs: 0, nextResetAtMs: imminent, nowMs }), 12_000 + RESET_WAKEUP_BUFFER_MS);
  const far = nowMs + 3_600_000;
  assert.equal(nextLiveRefreshDelayMs({ idleMs: DEEP_IDLE_THRESHOLD_MS, nextResetAtMs: far, nowMs }), DEEP_IDLE_REFRESH_MS);

  // Bounded post-reset retry delays when a reset has passed without rollover
  for (let i = 0; i < RESET_RETRY_DELAYS_MS.length; i += 1) {
    assert.equal(
      nextLiveRefreshDelayMs({ idleMs: 0, nowMs, resetPending: true, resetRetryCount: i }),
      RESET_RETRY_DELAYS_MS[i],
    );
  }
  assert.equal(
    nextLiveRefreshDelayMs({
      idleMs: 0,
      nowMs,
      resetPending: true,
      resetRetryCount: RESET_RETRY_DELAYS_MS.length,
    }),
    ACTIVE_REFRESH_MS,
  );
  assert.equal(
    nextLiveRefreshDelayMs({
      idleMs: DEEP_IDLE_THRESHOLD_MS,
      nowMs,
      resetPending: true,
      resetRetryCount: RESET_RETRY_DELAYS_MS.length + 1,
    }),
    DEEP_IDLE_REFRESH_MS,
  );
  assert.equal(
    nextLiveRefreshDelayMs({ hidden: true, idleMs: 0, nowMs, resetPending: true, resetRetryCount: 0 }),
    0,
  );
  assert.equal(
    nextLiveRefreshDelayMs({ paused: true, idleMs: 0, nowMs, resetPending: true, resetRetryCount: 0 }),
    0,
  );
});

test('nextOverlayPollDelayMs backs off from 2s open to 10s connected to 30s waiting', () => {
  assert.equal(nextOverlayPollDelayMs({ isOpen: true, hasConnectedSession: true, hasDebugPort: true }), 2_000);
  assert.equal(nextOverlayPollDelayMs({ isOpen: false, hasConnectedSession: true, hasDebugPort: true }), 10_000);
  assert.equal(nextOverlayPollDelayMs({ isOpen: false, hasConnectedSession: false, hasDebugPort: true }), 10_000);
  assert.equal(nextOverlayPollDelayMs({ isOpen: false, hasConnectedSession: false, hasDebugPort: false }), 30_000);
});

test('error retries are exponential, bounded, and lower priority than pause and reset retries', () => {
  assert.deepEqual(ERROR_RETRY_DELAYS_MS, [5_000, 10_000, 20_000, 40_000]);
  for (const [errorRetryCount, delay] of ERROR_RETRY_DELAYS_MS.entries()) {
    const opts = { idleMs: DEEP_IDLE_THRESHOLD_MS, errorPending: true, errorRetryCount };
    assert.equal(nextLiveRefreshDelayMs(opts), delay);
    assert.equal(nextLiveRefreshDelayMs({ ...opts, resetPending: true, resetRetryCount: 0 }), 2_000);
    assert.equal(nextLiveRefreshDelayMs({ ...opts, resetPending: true, resetRetryCount: 4 }), delay);
    assert.equal(nextLiveRefreshDelayMs({ ...opts, hidden: true }), 0);
    assert.equal(nextLiveRefreshDelayMs({ ...opts, paused: true }), 0);
  }
  assert.equal(nextLiveRefreshDelayMs({ idleMs: 0, errorPending: true, errorRetryCount: 4 }), ACTIVE_REFRESH_MS);
  const nowMs = Date.now();
  assert.equal(nextLiveRefreshDelayMs({
    idleMs: DEEP_IDLE_THRESHOLD_MS, errorPending: true, errorRetryCount: 4,
    nowMs, nextResetAtMs: nowMs + 1_000,
  }), 1_000 + RESET_WAKEUP_BUFFER_MS);
});

test('isQuotaFresh and earliestFutureResetMs handle freshness window and passed resets', () => {
  const t0 = Date.parse('2026-12-30T10:00:00.000Z');
  const captured = new Date(t0).toISOString();
  const future5h = new Date(t0 + 20_000).toISOString();
  const futureWeekly = new Date(t0 + 86_400_000).toISOString();
  const basePayload = {
    config: DEFAULT_CONFIG,
    dedicatedPools: [],
    pools: {
      gemini: {
        id: 'gemini' as const,
        name: 'Gemini',
        weeklyLeft: 80,
        resetAt: futureWeekly,
        fiveHourLeft: 50,
        fiveHourResetAt: future5h,
        capturedAt: captured,
        bucketCapturedAt: { weekly: captured, fiveHour: captured },
      },
      claude: {
        id: 'claude' as const,
        name: 'Claude & GPT',
        weeklyLeft: 100,
        resetAt: null,
        fiveHourLeft: 100,
        fiveHourResetAt: new Date(t0 + 5_000).toISOString(),
        capturedAt: captured,
        bucketCapturedAt: { weekly: captured, fiveHour: captured },
      },
    },
  };

  // Ignores claude 5h reset at 100% left; picks gemini's 20s reset.
  assert.equal(earliestFutureResetMs(basePayload, t0), t0 + 20_000);
  assert.equal(isQuotaFresh(basePayload, t0 + 10_000, 45_000), true);
  for (const id of ['gemini', 'claude'] as const) {
    for (const window of ['weekly', 'fiveHour'] as const) {
      for (const capture of [new Date(t0 - 60_000).toISOString(), new Date(t0 + 11_000).toISOString(), '', 'invalid']) {
        const mixed = {
          ...basePayload,
          pools: { ...basePayload.pools, [id]: {
            ...basePayload.pools[id],
            bucketCapturedAt: { ...basePayload.pools[id].bucketCapturedAt, [window]: capture },
          } },
        };
        assert.equal(isQuotaFresh(mixed, t0 + 10_000, 45_000), false, `${id}:${window}:${capture}`);
      }
    }
  }
  assert.equal(isQuotaFresh({
    ...basePayload,
    pools: { ...basePayload.pools, gemini: { ...basePayload.pools.gemini, bucketCapturedAt: { weekly: captured } } },
  }, t0 + 10_000, 45_000), false);
  assert.equal(isQuotaFresh({
    ...basePayload,
    dedicatedPools: [{ ...basePayload.pools.gemini, id: 'argon' as const,
      bucketCapturedAt: { weekly: new Date(t0 - 60_000).toISOString(), fiveHour: captured } }],
  }, t0 + 10_000, 45_000), false);
  assert.equal(isQuotaFresh({
    dedicatedPools: [],
    pools: {
      gemini: { ...basePayload.pools.gemini, weeklyLeft: null, fiveHourLeft: null },
      claude: { ...basePayload.pools.claude, weeklyLeft: null, fiveHourLeft: null },
    },
  }, t0 + 10_000, 45_000), false);
  assert.equal(isQuotaFresh(basePayload, t0 + 46_000, 45_000), false);
  // Reset passed at t0 + 20s even though capture is only 21s old -> not fresh!
  assert.equal(hasResetPassedSinceCapture(basePayload, t0 + 21_000), true);
  assert.equal(pendingResetSignature(basePayload, t0 + 10_000), '');
  assert.equal(pendingResetSignature(basePayload, t0 + 21_000), `gemini:fiveHour:${future5h}`);
  assert.equal(isQuotaFresh(basePayload, t0 + 21_000, 45_000), false);

  // Once post-reset bucket is captured, pendingResetSignature clears
  const rolledOver = {
    ...basePayload,
    pools: {
      ...basePayload.pools,
      gemini: {
        ...basePayload.pools.gemini,
        fiveHourLeft: 100,
        fiveHourResetAt: new Date(t0 + 5 * 3_600_000).toISOString(),
        capturedAt: new Date(t0 + 22_000).toISOString(),
        bucketCapturedAt: { weekly: captured, fiveHour: new Date(t0 + 22_000).toISOString() },
      },
    },
  };
  assert.equal(pendingResetSignature(rolledOver, t0 + 25_000), '');
  assert.equal(hasResetPassedSinceCapture(rolledOver, t0 + 25_000), false);

  const changed = {
    ...basePayload,
    pools: {
      ...basePayload.pools,
      gemini: { ...basePayload.pools.gemini, weeklyLeft: 79 },
    },
  };
  assert.notEqual(quotaPayloadSignature(basePayload), quotaPayloadSignature(changed));
  const signature = quotaPayloadSignature(basePayload);
  const configChanges = [
    { workDays: [0] }, { workStartHour: 7 }, { workEndHour: 20 }, { prorateToday: true },
    { holidays: ['2026-12-31'] }, { colorMode: 'used' as const }, { reservePct: 12 },
    { fiveHourReservePct: 15 }, { showNanoBanana: false },
  ];
  for (const config of configChanges) {
    assert.notEqual(quotaPayloadSignature({ ...basePayload, config: { ...DEFAULT_CONFIG, ...config } }), signature);
  }
  assert.notEqual(quotaPayloadSignature({ ...basePayload, source: 'partial' }), signature);
  assert.notEqual(quotaPayloadSignature({ ...basePayload, poolSources: { gemini: 'cached', claude: 'live' } }), signature);
  assert.notEqual(quotaPayloadSignature({ ...basePayload, freshBuckets: { gemini: ['weekly'] } }), signature);
  for (const window of ['weekly', 'fiveHour'] as const) {
    assert.notEqual(quotaPayloadSignature({ ...basePayload, pools: { ...basePayload.pools,
      gemini: { ...basePayload.pools.gemini, bucketCapturedAt: { ...basePayload.pools.gemini.bucketCapturedAt,
        [window]: new Date(t0 + 1_000).toISOString() } } } }), signature);
  }
});

test('HybridLiveProvider.refreshFromLive honors minAgeMs freshness guard and bypasses it on reset/manual refresh', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-fresh-guard-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new UsageStore(dir);
  const t0 = new Date('2026-12-30T10:00:00.000Z');
  const soonReset = new Date(t0.getTime() + 30_000).toISOString();
  store.updatePools({
    gemini: {
      weeklyLeft: 75,
      resetAt: new Date(t0.getTime() + 5 * 86_400_000).toISOString(),
      fiveHourLeft: 40,
      fiveHourResetAt: soonReset,
    },
  }, t0);

  let fetchCalls = 0;
  const provider = new HybridLiveProvider(store, {
    source: 'language-server',
    address: '127.0.0.1:42100',
    csrfToken: 'test-csrf',
    disableContext: true,
    disableNanoBanana: true,
    fetchImpl: async () => {
      fetchCalls += 1;
      return Response.json({
        response: {
          groups: [
            {
              buckets: [
                { bucketId: 'gemini-5h', remainingFraction: 1, resetTime: new Date(t0.getTime() + 5 * 3_600_000).toISOString() },
              ],
            },
          ],
        },
      });
    },
  });

  // Within 45s and before reset -> skips fetch
  const skipped = await provider.refreshFromLive(new Date(t0.getTime() + 10_000), { minAgeMs: 45_000 });
  assert.equal(fetchCalls, 0);
  assert.equal(skipped.source, 'cached');
  assert.equal(skipped.refreshOutcome, 'fresh-skip');

  // No minAgeMs (manual refresh) -> fetches immediately
  await provider.refreshFromLive(new Date(t0.getTime() + 12_000));
  assert.equal(fetchCalls, 1);

  // Reset seed to force reset-passed check with recent capture
  const t1 = new Date(t0.getTime() + 20_000);
  store.updatePools({
    gemini: { fiveHourLeft: 10, fiveHourResetAt: soonReset },
  }, t1);
  // Capture is only 15s old, but soonReset (t0 + 30s) has passed at t0 + 35s -> fetches!
  await provider.refreshFromLive(new Date(t0.getTime() + 35_000), { minAgeMs: 45_000 });
  assert.equal(fetchCalls, 2);
});

test('HybridLiveProvider reports live, partial and failed without treating a failed fetch as a capture', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-refresh-outcome-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new UsageStore(dir);
  const now = new Date('2026-12-30T10:00:00Z');
  let buckets: Array<Record<string, unknown>> = [
    { bucketId: 'gemini-weekly', remainingFraction: 0.7 },
    { bucketId: 'gemini-5h', remainingFraction: 0.8 },
    { bucketId: '3p-weekly', remainingFraction: 0.6 },
    { bucketId: '3p-5h', remainingFraction: 0.5 },
  ];
  const provider = new HybridLiveProvider(store, {
    source: 'language-server', address: '127.0.0.1:42100', csrfToken: 'test',
    disableContext: true, disableNanoBanana: true,
    fetchImpl: async () => Response.json({ response: { groups: [{ buckets }] } }),
  });
  const live = await provider.refreshFromLive(now);
  assert.equal(live.refreshOutcome, 'live');
  buckets = [{ bucketId: 'gemini-weekly', remainingFraction: 0.66 }];
  const partial = await provider.refreshFromLive(new Date(now.getTime() + 1_000));
  assert.equal(partial.refreshOutcome, 'partial');
  assert.equal(partial.pools.claude.weeklyLeft, 60);
  buckets = [];
  const failed = await provider.refreshFromLive(new Date(now.getTime() + 2_000));
  assert.equal(failed.refreshOutcome, 'failed');
  assert.deepEqual(failed.pools, partial.pools);
  buckets = [{ bucketId: 'gemini-5h', remainingFraction: 1, resetTime: now.toISOString() }];
  const noFresh = await provider.refreshFromLive(new Date(now.getTime() + 3_000));
  assert.equal(noFresh.refreshOutcome, 'failed');
  assert.deepEqual(noFresh.pools, partial.pools);
});

test('usage-gauge CLI --min-age-ms skips agy invocation when state.json is fresh', { skip: process.platform === 'win32' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cli-minage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = installFakeAgy(dir);
  const dataDir = path.join(dir, 'data');
  const store = new UsageStore(dataDir);
  const now = new Date();
  store.updatePools({
    gemini: {
      weeklyLeft: 80,
      resetAt: new Date(now.getTime() + 5 * 86_400_000).toISOString(),
      fiveHourLeft: 90,
      fiveHourResetAt: new Date(now.getTime() + 3 * 3_600_000).toISOString(),
    },
  }, now);
  env.AGY_TEST_OUTPUT = JSON.stringify(usageResponse({ id: 'gemini-weekly', remaining_fraction: 0.5 }));
  fs.writeFileSync(env.AGY_TEST_LOG!, '');

  const launcher = path.resolve('bin/usage-gauge');
  const freshOut = await execFileAsync(launcher, ['--json', `--data_dir=${dataDir}`, '--min-age-ms=45000'], { env });
  const freshPayload = JSON.parse(freshOut.stdout) as { source: string; pools: { gemini: { weeklyLeft: number } } };
  assert.equal(freshPayload.source, 'cached');
  assert.equal(freshPayload.pools.gemini.weeklyLeft, 80);
  assert.equal(fs.readFileSync(env.AGY_TEST_LOG!, 'utf8').trim(), '');

  // Stale state triggers agy invocation
  const stale = new Date(now.getTime() - 120_000);
  const staleDataDir = path.join(dir, 'stale-data');
  new UsageStore(staleDataDir).updatePools({ gemini: { weeklyLeft: 80 } }, stale);
  await execFileAsync(launcher, ['--json', `--data_dir=${staleDataDir}`, '--min-age-ms=45000'], { env });
  assert.match(fs.readFileSync(env.AGY_TEST_LOG!, 'utf8'), /usage --json/);
});
