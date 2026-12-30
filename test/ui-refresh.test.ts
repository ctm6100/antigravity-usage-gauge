import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { build } from 'esbuild';
import { computeStructuredPayload } from '../src/core/pacing.js';
import { DEFAULT_FRESHNESS_GUARD_MS } from '../src/core/poll-scheduler.js';
import { DEFAULT_CONFIG } from '../src/core/store.js';
import type { StructuredGaugePayload } from '../src/core/types.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function settle() {
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
}

test('floating refresh guards response ordering, fingerprint acceptance, config and lifecycle races', async () => {
  const output = await build({
    entryPoints: ['floating/ui/main.ts'], bundle: true, format: 'iife', platform: 'browser', write: false,
  });
  const now = new Date();
  const payload = (left: number, colorMode: 'used' | 'remaining' = 'remaining'): StructuredGaugePayload => {
    const pool = { id: 'gemini' as const, name: 'Gemini', weeklyLeft: left, fiveHourLeft: left,
      resetAt: null, capturedAt: now.toISOString() };
    return { ...computeStructuredPayload({
      config: { ...DEFAULT_CONFIG, colorMode }, pools: { gemini: pool, claude: { ...pool, id: 'claude' } },
    }, [], now), source: 'live', refreshOutcome: 'live',
    freshBuckets: { gemini: ['weekly', 'fiveHour'], claude: ['weekly', 'fiveHour'] } };
  };
  const nodes = new Map<string, FakeElement>();
  class FakeElement {
    html = '';
    className = '';
    textContent = '';
    title = '';
    dataset: Record<string, string> = {};
    style = { setProperty() {}, removeProperty() {} };
    handlers = new Map<string, () => void>();
    get innerHTML() { return this.html; }
    set innerHTML(value: string) { this.html = value; nodes.clear(); }
    setAttribute() {}
    removeAttribute() {}
    addEventListener(name: string, handler: () => void) { this.handlers.set(name, handler); }
    querySelectorAll() { return []; }
    getBoundingClientRect() { return { height: 48 }; }
    click() { this.handlers.get('click')?.(); }
    classList = { toggle() {} };
  }
  const shell = new FakeElement();
  const node = (id: string) => {
    if (!nodes.has(id)) nodes.set(id, new FakeElement());
    return nodes.get(id)!;
  };
  const events = new Map<string, () => void>();
  const document = {
    hidden: false, documentElement: new FakeElement(),
    getElementById: (id: string) => id === 'app' ? shell : shell.html.includes(`id="${id}"`) ? node(id) : null,
    querySelectorAll: (selector: string) => {
      if (selector !== '.segmented-btn[data-mode]' || !shell.html.includes('segmented-btn')) return [];
      return (['remaining', 'used'] as const).map((mode) => {
        const button = node(mode);
        button.dataset.mode = mode;
        return button;
      });
    },
    addEventListener: (name: string, handler: () => void) => events.set(name, handler),
  };
  let timerId = 0;
  const timers = new Map<number, { fn: () => void; ms: number }>();
  const intervals = new Map<number, { fn: () => void; ms: number }>();
  const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
  const registration = deferred<() => void>();
  const snapshot = deferred<boolean>();
  let onActive: (event: { payload: boolean }) => void = () => {};
  let fingerprint = 'initial';
  const cached: Array<Promise<StructuredGaugePayload>> = [];
  const live: Array<Promise<StructuredGaugePayload>> = [];
  const saves: Array<Promise<StructuredGaugePayload>> = [];
  const invoke = async (cmd: string, args?: Record<string, unknown>) => {
    calls.push({ cmd, args });
    if (cmd === 'get_widget_active') return snapshot.promise;
    if (cmd === 'get_data_fingerprint') return fingerprint;
    if (cmd === 'fetch_usage_payload') return (args?.cached ? cached : live).shift() ?? payload(80);
    if (cmd === 'save_usage_config') return saves.shift() ?? payload(65, 'used');
    if (cmd === 'set_widget_size') return;
    throw new Error(`Unexpected command: ${cmd}`);
  };
  const window = {
    __TAURI__: { core: { invoke }, event: { listen: (_name: string, cb: typeof onActive) => {
      onActive = cb;
      return registration.promise;
    } } },
    localStorage: { getItem: () => null, setItem() {} },
    setTimeout: (fn: () => void, ms: number) => { timers.set(++timerId, { fn, ms }); return timerId; },
    clearTimeout: (id: number) => timers.delete(id),
    setInterval: (fn: () => void, ms: number) => { intervals.set(++timerId, { fn, ms }); return timerId; },
    clearInterval: (id: number) => intervals.delete(id),
    addEventListener() {},
  };
  vm.runInNewContext(output.outputFiles[0].text, {
    document, window, console: { warn() {}, error() {} }, requestAnimationFrame: (fn: () => void) => fn(),
  });
  assert.ok(!calls.some((call) => call.cmd === 'get_widget_active'));
  registration.resolve(() => {});
  await settle();
  assert.ok(calls.some((call) => call.cmd === 'get_widget_active'));
  onActive({ payload: false });
  snapshot.resolve(true);
  await settle();
  assert.ok(!calls.some((call) => call.cmd === 'fetch_usage_payload' && call.args?.cached === false));

  const firstLive = deferred<StructuredGaugePayload>();
  live.push(firstLive.promise);
  onActive({ payload: true });
  await settle();
  const firstCheck = calls.find((call) => call.cmd === 'fetch_usage_payload' && call.args?.cached === false);
  assert.equal(firstCheck?.args?.minAgeMs, DEFAULT_FRESHNESS_GUARD_MS);
  node('pill-refresh-btn').click();
  assert.match(shell.html, /id="pill-refresh-btn"[^>]*aria-busy="true" disabled/);
  assert.equal(calls.filter((call) => call.cmd === 'fetch_usage_payload' && call.args?.cached === false).length, 1);
  fingerprint = 'external-write-during-live';
  firstLive.resolve(payload(75));
  await settle();

  const poll = () => {
    const interval = [...intervals.values()].find((entry) => entry.ms === 5_000);
    assert.ok(interval);
    interval.fn();
  };
  const olderCache = deferred<StructuredGaugePayload>();
  cached.push(olderCache.promise);
  poll();
  await settle();
  assert.equal(cached.length, 0, 'pre-fetch fingerprint must not swallow an external write');
  const newerLive = deferred<StructuredGaugePayload>();
  live.push(newerLive.promise);
  node('pill-refresh-btn').click();
  await settle();
  newerLive.resolve(payload(70));
  await settle();
  olderCache.resolve(payload(20));
  await settle();
  assert.match(shell.html, />70%<\/span>/);
  assert.doesNotMatch(shell.html, />20%<\/span>/);

  fingerprint = 'retryable-cache-write';
  const failedCache = deferred<StructuredGaugePayload>();
  cached.push(failedCache.promise);
  poll();
  await settle();
  failedCache.reject(new Error('Transient read failure'));
  await settle();
  cached.push(Promise.resolve({ ...payload(68, 'used'), source: 'cached', freshBuckets: undefined }));
  poll();
  await settle();
  assert.equal(cached.length, 0, 'failed reads must not commit their fingerprint');
  assert.match(shell.html, />32%<\/span>/, 'authoritative polled color mode must be applied');
  assert.equal(node('pill-freshness').className, 'pill-freshness is-ok', 'recent saved captures are not stale');

  node('pill-toggle-btn').click();
  await settle();
  fingerprint = 'old-config-poll';
  const oldConfig = deferred<StructuredGaugePayload>();
  cached.push(oldConfig.promise);
  poll();
  await settle();
  const save = deferred<StructuredGaugePayload>();
  saves.push(save.promise);
  node('remaining').click();
  await settle();
  save.resolve(payload(65, 'remaining'));
  await settle();
  oldConfig.resolve(payload(10, 'used'));
  await settle();
  assert.match(shell.html, />65%<\/span>/);
  assert.match(shell.html, /segmented-btn active" data-mode="remaining"/);
  assert.doesNotMatch(shell.html, />90%<\/span>/);
});
