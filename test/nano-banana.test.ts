import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HybridLiveProvider } from '../src/core/live-provider.js';
import { createNanoBananaTracker, parseDurationMs } from '../src/core/nano-banana.js';
import { computeStructuredPayload, createSnapshotFromCountdown } from '../src/core/pacing.js';
import { formatQuotaSummary } from '../src/core/quota-summary.js';
import { DEFAULT_CONFIG, UsageStore } from '../src/core/store.js';
import { BANANA_PHOTO_ICON, NEON_BANANA_ICON } from '../src/ui/icons.js';
import {
  formatRelativeAge,
  renderNanoBananaFooter,
  renderNanoBananaPillDot,
  resolveEffectiveStatus,
  tickNanoBananaAgeElements,
} from '../src/ui/nano-banana-row.js';
import { renderPoolCard } from '../src/ui/pool-cards.js';

function makeBrainDir(t: { after(fn: () => void): void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-nb-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeTranscript(
  brainDir: string,
  convId: string,
  steps: Array<Record<string, unknown>>,
  mtimeMs: number,
  filename: 'transcript.jsonl' | 'transcript_full.jsonl' = 'transcript.jsonl',
): string {
  const logsDir = path.join(brainDir, convId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const filePath = path.join(logsDir, filename);
  fs.writeFileSync(filePath, steps.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf8');
  const dt = new Date(mtimeMs);
  fs.utimesSync(filePath, dt, dt);
  return filePath;
}

test('parseDurationMs parses Go-style countdown durations and rejects invalid values', () => {
  assert.equal(parseDurationMs('4h44m39s'), (4 * 3600 + 44 * 60 + 39) * 1000);
  assert.equal(parseDurationMs('3h11m56s'), (3 * 3600 + 11 * 60 + 56) * 1000);
  assert.equal(parseDurationMs('15m'), 15 * 60 * 1000);
  assert.equal(parseDurationMs('45s'), 45 * 1000);
  assert.equal(parseDurationMs('0s'), null);
  assert.equal(parseDurationMs(''), null);
  assert.equal(parseDurationMs('tomorrow'), null);
});

test('detects image-bucket 429 quota reached and expires back to ready after resetAt', (t) => {
  const brainDir = makeBrainDir(t);
  const eventAt = Date.parse('2026-12-20T04:24:42.000Z');
  writeTranscript(brainDir, '56ecf4df-test', [
    {
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-20T04:24:39.000Z',
      tool_calls: [{ name: 'generate_image' }],
    },
    {
      type: 'GENERIC',
      status: 'ERROR',
      created_at: '2026-12-20T04:24:42.000Z',
      content: 'Encountered error in step execution: image generation quota exceeded, try again later: transport error (ResourceExhausted, HTTP 429): You have exhausted your capacity on this model. Your quota will reset after 4h44m39s.: RESOURCE_EXHAUSTED (code 429): You have exhausted your capacity on this model. Your quota will reset after 4h44m39s.',
    },
  ], eventAt);

  let now = eventAt + 60_000;
  const tracker = createNanoBananaTracker({ directory: brainDir, clock: () => now, scanThrottleMs: 0 });
  const active = tracker.readCurrent(now);
  assert.equal(active.state, 'quota_reached');
  assert.equal(active.quotaScope, 'image_bucket');
  assert.equal(active.httpStatus, 429);
  assert.equal(active.errorCode, 'RESOURCE_EXHAUSTED');
  assert.equal(active.recentCalls5h, 1);
  assert.equal(active.resetAt, new Date(eventAt + parseDurationMs('4h44m39s')!).toISOString());

  // After resetAt passes, state automatically transitions back to ready without re-parsing
  now = Date.parse(active.resetAt!) + 1_000;
  const expired = tracker.readCurrent(now);
  assert.equal(expired.state, 'ready');
  assert.equal(expired.resetAt, undefined);
});

test('detects baseline 429 on image-generator subagent system message', (t) => {
  const brainDir = makeBrainDir(t);
  const eventAt = Date.parse('2026-12-19T19:39:26.000Z');
  const loggedAt = Date.parse('2026-12-19T19:45:00.000Z');
  writeTranscript(brainDir, 'e013545f-test', [
    {
      type: 'SYSTEM_MESSAGE',
      created_at: new Date(loggedAt).toISOString(),
      content: '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-19T19:39:26Z sender=system priority=MESSAGE_PRIORITY_HIGH content=The subagent Helium Low Icon Generator (image-generator) with id "cd0c78fb" encountered an error and has either stopped or failed to start execution: RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h11m56s.\n</SYSTEM_MESSAGE>',
    },
  ], loggedAt);

  const tracker = createNanoBananaTracker({ directory: brainDir, scanThrottleMs: 0 });
  const status = tracker.readCurrent(eventAt + 10_000);
  assert.equal(status.state, 'quota_reached');
  assert.equal(status.quotaScope, 'baseline');
  assert.equal(status.httpStatus, 429);
  assert.equal(status.recentCalls5h, 0);
  assert.equal(status.lastEventAt, new Date(eventAt).toISOString());
  assert.equal(status.resetAt, new Date(eventAt + parseDurationMs('3h11m56s')!).toISOString());
});

test('ignores read_file output containing baseline 429 system message fixture', (t) => {
  const brainDir = makeBrainDir(t);
  const now = Date.parse('2026-12-25T19:20:41.000Z');
  writeTranscript(brainDir, 'conv-read-file-fixture', [
    {
      type: 'GENERIC',
      source: 'MODEL',
      status: 'DONE',
      created_at: new Date(now).toISOString(),
      content: '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-25T19:20:41Z sender=system priority=MESSAGE_PRIORITY_HIGH content=The subagent Helium Low Icon Generator (image-generator) with id "cd0c78fb" encountered an error and has either stopped or failed to start execution: RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h11m56s.\n</SYSTEM_MESSAGE>',
    },
  ], now);

  const tracker = createNanoBananaTracker({ directory: brainDir, scanThrottleMs: 0 });
  const status = tracker.readCurrent(now + 10_000);
  assert.equal(status.state, 'ready');
  assert.equal(status.recentCalls5h, 0);
});

test('detects 503 server busy, 500/504 errors, and safety blocks with TTL expiry', (t) => {
  const brainDir = makeBrainDir(t);
  const t0 = Date.parse('2026-12-21T06:41:46.000Z');
  writeTranscript(brainDir, 'conv-503', [
    {
      type: 'GENERIC',
      status: 'ERROR',
      created_at: '2026-12-21T06:41:46.000Z',
      content: 'Encountered error in step execution: image failed to generate: transport error (Unavailable, HTTP 503): No capacity available for model gemini-nano-banana-3 on the server: UNAVAILABLE (code 503)',
    },
  ], t0);

  const tracker = createNanoBananaTracker({ directory: brainDir, scanThrottleMs: 0 });
  const busy = tracker.readCurrent(t0 + 2 * 60_000);
  assert.equal(busy.state, 'server_busy');
  assert.equal(busy.model, 'gemini-nano-banana-3');
  assert.equal(busy.httpStatus, 503);
  assert.equal(tracker.readCurrent(t0 + 16 * 60_000).state, 'ready');

  const t1 = t0 + 20 * 60_000;
  writeTranscript(brainDir, 'conv-500', [
    {
      type: 'GENERIC',
      status: 'ERROR',
      created_at: new Date(t1).toISOString(),
      content: 'Encountered error in step execution: image failed to generate: transport error (Internal, HTTP 500): INTERNAL',
    },
  ], t1);
  const err = tracker.readCurrent(t1 + 60_000);
  assert.equal(err.state, 'error');
  assert.equal(err.httpStatus, 500);
  assert.equal(tracker.readCurrent(t1 + 11 * 60_000).state, 'ready');

  const t2 = t1 + 15 * 60_000;
  writeTranscript(brainDir, 'conv-block', [
    {
      type: 'GENERIC',
      tool_name: 'generate_image',
      status: 'ERROR',
      created_at: new Date(t2).toISOString(),
      content: 'Encountered error in step execution: image failed to generate: IMAGE_SAFETY',
    },
  ], t2);
  const blocked = tracker.readCurrent(t2 + 30_000);
  assert.equal(blocked.state, 'blocked');
  assert.equal(blocked.errorCode, 'IMAGE_SAFETY');
  assert.equal(tracker.readCurrent(t2 + 11 * 60_000).state, 'ready');
});

test('ignores prose/search/code mentions and clears earlier errors on newer success', (t) => {
  const brainDir = makeBrainDir(t);
  const base = Date.parse('2026-12-22T04:00:00.000Z');

  // False positives only (including DONE command output and SYSTEM_MESSAGE plan text)
  writeTranscript(brainDir, 'conv-meta', [
    {
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      created_at: new Date(base).toISOString(),
      content: 'Why did generate_image fail with RESOURCE_EXHAUSTED (code 429) and HTTP 503 UNAVAILABLE and IMAGE_SAFETY?',
    },
    {
      type: 'PLANNER_RESPONSE',
      created_at: new Date(base + 5_000).toISOString(),
      content: 'Research summary: HTTP 503 No capacity available for model gemini-nano-banana-3, IMAGE_SAFETY, NO_IMAGE.',
    },
    {
      type: 'GENERIC',
      status: 'DONE',
      source: 'MODEL',
      created_at: new Date(base + 6_000).toISOString(),
      content: 'Command exited with code 0.\nCommand output:\nEncountered error in step execution: image failed to generate: transport error (Internal, HTTP 500): INTERNAL\nimage generation quota exceeded, try again later: transport error (ResourceExhausted, HTTP 429): reset after 4h44m39s',
    },
    {
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM',
      status: 'DONE',
      created_at: new Date(base + 7_000).toISOString(),
      content: '<SYSTEM_MESSAGE>\n<plan>\nimage failed to generate: with HTTP 500 / INTERNAL\n(image-generator) RESOURCE_EXHAUSTED (code 429): Resets in 3h11m56s.\n</plan>\n</SYSTEM_MESSAGE>',
    },
  ], base + 7_000);

  const tracker = createNanoBananaTracker({ directory: brainDir, scanThrottleMs: 0 });
  const clean = tracker.readCurrent(base + 10_000);
  assert.equal(clean.state, 'ready');
  assert.equal(clean.recentCalls5h, 0);

  // Earlier 503 cleared by a newer successful generate_image step
  writeTranscript(brainDir, 'conv-503-then-ok', [
    {
      type: 'GENERIC',
      status: 'ERROR',
      created_at: new Date(base + 20_000).toISOString(),
      content: 'Encountered error in step execution: image failed to generate: transport error (Unavailable, HTTP 503): No capacity available for model gemini-nano-banana-3 on the server',
    },
    {
      type: 'PLANNER_RESPONSE',
      created_at: new Date(base + 60_000).toISOString(),
      tool_calls: [{ name: 'generate_image' }],
    },
    {
      type: 'GENERIC',
      status: 'DONE',
      created_at: new Date(base + 65_000).toISOString(),
      content: 'Saved generated image successfully.',
    },
  ], base + 65_000);

  const recovered = tracker.readCurrent(base + 70_000);
  assert.equal(recovered.state, 'ready');
  assert.equal(recovered.recentCalls5h, 2);
});

test('renders Option 2 neon status pill only on Gemini card and Option 3 pill dot states', () => {
  const now = new Date('2026-12-22T06:00:00.000Z');
  const resetAt = new Date(now.getTime() + 4 * 3_600_000 + 44 * 60_000).toISOString();
  const quotaStatus = {
    state: 'quota_reached' as const,
    httpStatus: 429,
    errorCode: 'RESOURCE_EXHAUSTED',
    quotaScope: 'image_bucket' as const,
    resetAt,
    recentCalls5h: 4,
    etag: 'abc',
  };
  const payload = computeStructuredPayload({
    config: DEFAULT_CONFIG,
    pools: {
      gemini: createSnapshotFromCountdown('gemini', 'Gemini', 58, 5, 1, 72, now),
      claude: createSnapshotFromCountdown('claude', 'Claude & GPT', 50, 6, 7, 100, now),
    },
  }, [], now);
  payload.nanoBanana = quotaStatus;

  const geminiHtml = renderPoolCard('gemini', payload.pools.gemini, payload.timelines.gemini, 'remaining', payload);
  const claudeHtml = renderPoolCard('claude', payload.pools.claude, payload.timelines.claude, 'remaining', payload);

  assert.ok(geminiHtml.includes('class="nb-footer"'));
  assert.ok(geminiHtml.includes('Nano Banana'));
  assert.ok(geminiHtml.includes(NEON_BANANA_ICON));
  assert.ok(geminiHtml.includes('· 4 × '));
  assert.ok(geminiHtml.includes(BANANA_PHOTO_ICON));
  assert.ok(geminiHtml.includes('(5h)'));
  assert.ok(geminiHtml.includes('Quota reached'));
  assert.ok(geminiHtml.includes(`data-five-hour-reset="${resetAt}"`));
  assert.ok(geminiHtml.includes('data-nb-reset="1"'));
  assert.ok(!claudeHtml.includes('nb-footer'));

  // Hidden when showNanoBanana is false
  const hiddenPayload = { ...payload, config: { ...payload.config, showNanoBanana: false } };
  const hiddenGeminiHtml = renderPoolCard('gemini', hiddenPayload.pools.gemini, hiddenPayload.timelines.gemini, 'remaining', hiddenPayload);
  assert.ok(!hiddenGeminiHtml.includes('nb-footer'));

  // Other footer states
  const busyHtml = renderNanoBananaFooter({
    state: 'server_busy',
    model: 'gemini-nano-banana-3',
    httpStatus: 503,
    lastEventAt: new Date(now.getTime() - 2 * 60_000).toISOString(),
    recentCalls5h: 1,
    etag: 'b',
  }, now.getTime());
  assert.ok(busyHtml.includes('Server busy · 503'));
  assert.ok(busyHtml.includes('2m ago'));
  assert.ok(busyHtml.includes('nb-avatar is-busy'));

  const readyHtml = renderNanoBananaFooter({ state: 'ready', recentCalls5h: 0, etag: 'r' }, now.getTime());
  assert.ok(readyHtml.includes('is-ready'));
  assert.ok(readyHtml.includes('Ready'));
  assert.ok(!readyHtml.includes('nb-call-icon'));

  const floatingHtml = renderNanoBananaFooter(quotaStatus, now.getTime(), { showCalls: false });
  assert.ok(floatingHtml.includes('Nano Banana'));
  assert.ok(floatingHtml.includes('Quota reached'));
  assert.ok(!floatingHtml.includes('nb-calls'));
  assert.ok(!floatingHtml.includes('nb-call-icon'));

  // Expired quota auto-renders as Ready
  const expiredHtml = renderNanoBananaFooter({ ...quotaStatus, resetAt: new Date(now.getTime() - 1000).toISOString() }, now.getTime());
  assert.ok(expiredHtml.includes('is-ready'));
  assert.ok(!expiredHtml.includes('Quota reached'));

  // Option 3 mini pill dot
  assert.ok(renderNanoBananaPillDot(quotaStatus, now.getTime()).includes('is-error is-pulse'));
  assert.ok(renderNanoBananaPillDot({ state: 'server_busy', httpStatus: 503, recentCalls5h: 0, etag: 'b' }, now.getTime()).includes('is-warning is-pulse'));
  assert.ok(renderNanoBananaPillDot({ state: 'error', httpStatus: 500, recentCalls5h: 0, etag: 'e' }, now.getTime()).includes('pill-nb-dot is-warning"'));
  assert.equal(renderNanoBananaPillDot({ state: 'ready', recentCalls5h: 0, etag: 'r' }, now.getTime()), '');
  assert.equal(renderNanoBananaPillDot(undefined, now.getTime()), '');
  assert.equal(renderNanoBananaPillDot({ ...quotaStatus, resetAt: new Date(now.getTime() - 1000).toISOString() }, now.getTime()), '');
  assert.equal(renderNanoBananaPillDot({ state: 'blocked', recentCalls5h: 0, etag: 'x' }, now.getTime()), '');

  // Relative age helper
  assert.equal(formatRelativeAge(new Date(now.getTime() - 20_000).toISOString(), now.getTime()), 'just now');
  assert.equal(formatRelativeAge(new Date(now.getTime() - 5 * 60_000).toISOString(), now.getTime()), '5m ago');
  assert.equal(formatRelativeAge(new Date(now.getTime() - 2 * 3_600_000).toISOString(), now.getTime()), '2h ago');

  // CLI text summary
  const summaryWithQuota = formatQuotaSummary(payload).text;
  assert.ok(summaryWithQuota.includes(`  Nano Banana: quota reached (HTTP 429); resets ${resetAt}`));

  const hiddenSummary = formatQuotaSummary({ ...payload, config: { ...payload.config, showNanoBanana: false } }).text;
  assert.ok(!hiddenSummary.includes('Nano Banana:'));

  payload.nanoBanana = { state: 'ready', recentCalls5h: 0, etag: 'idle' };
  assert.ok(!formatQuotaSummary(payload).text.includes('Nano Banana:'));
});

test('ignores nested SYSTEM_MESSAGE lines in task/subagent/plan/report outputs and accepts real preamble', (t) => {
  const brainDir = makeBrainDir(t);
  const now = Date.parse('2026-12-26T00:00:00.000Z');
  const fixtureLine = '[Message] timestamp=2026-12-26T00:00:00Z sender=system priority=MESSAGE_PRIORITY_HIGH content=The subagent Helium Low Icon Generator (image-generator) with id "cd0c78fb" encountered an error and has either stopped or failed to start execution: RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h11m56s.';

  writeTranscript(brainDir, 'conv-nested-sys', [
    {
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM',
      status: 'DONE',
      created_at: new Date(now).toISOString(),
      content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-26T00:00:00Z sender=conv/task-55 priority=MESSAGE_PRIORITY_HIGH content=Task finished.\nCommand output:\n${fixtureLine}\n</SYSTEM_MESSAGE>`,
    },
    {
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM',
      status: 'DONE',
      created_at: new Date(now + 1_000).toISOString(),
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-26T00:00:01Z sender=subagent-uuid priority=MESSAGE_PRIORITY_HIGH content=Summary:\n${fixtureLine}\n</SYSTEM_MESSAGE>`,
    },
    {
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM',
      status: 'DONE',
      created_at: new Date(now + 2_000).toISOString(),
      content: `<SYSTEM_MESSAGE>\n<plan>\n${fixtureLine}\n</plan>\n</SYSTEM_MESSAGE>`,
    },
    {
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM',
      status: 'DONE',
      created_at: new Date(now + 3_000).toISOString(),
      content: `<SYSTEM_MESSAGE>\n<report>\n${fixtureLine}\n</report>\n</SYSTEM_MESSAGE>`,
    },
  ], now + 3_000);

  const tracker = createNanoBananaTracker({ directory: brainDir, scanThrottleMs: 0 });
  assert.equal(tracker.readCurrent(now + 10_000).state, 'ready');

  // Real Antigravity preamble wrapping a genuine sender=system baseline 429
  const realAt = now + 20_000;
  writeTranscript(brainDir, 'conv-real-preamble', [
    {
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM',
      created_at: new Date(realAt + 5_000).toISOString(),
      content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=${new Date(realAt).toISOString()} sender=system priority=MESSAGE_PRIORITY_HIGH content=The subagent Helium Low Icon Generator (image-generator) with id "cd0c78fb" encountered an error and has either stopped or failed to start execution: RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h11m56s.\n</SYSTEM_MESSAGE>`,
    },
  ], realAt + 5_000);

  const hit = tracker.readCurrent(realAt + 10_000);
  assert.equal(hit.state, 'quota_reached');
  assert.equal(hit.quotaScope, 'baseline');
  assert.equal(hit.lastEventAt, new Date(realAt).toISOString());
  assert.equal(hit.resetAt, new Date(realAt + parseDurationMs('3h11m56s')!).toISOString());
});

test('ignores failed non-image tools and preserves parallel generate_image errors', (t) => {
  const brainDir = makeBrainDir(t);
  const base = Date.parse('2026-12-26T01:00:00.000Z');

  // Failed edit_file and run_command quoting image error strings (paired and standalone)
  writeTranscript(brainDir, 'conv-non-image-err', [
    {
      type: 'PLANNER_RESPONSE',
      created_at: new Date(base).toISOString(),
      tool_calls: [{ name: 'edit_file' }, { name: 'run_command' }],
    },
    {
      type: 'GENERIC',
      status: 'ERROR',
      error: 'Target not found: image generation quota exceeded, try again later: transport error (ResourceExhausted, HTTP 429): reset after 4h44m39s',
      created_at: new Date(base + 1_000).toISOString(),
      content: 'Encountered error in step execution: Target not found',
    },
    {
      type: 'GENERIC',
      status: 'ERROR',
      exit_code: 1,
      created_at: new Date(base + 2_000).toISOString(),
      content: 'Command exited with code 1.\nimage failed to generate: transport error (Unavailable, HTTP 503): No capacity available for model gemini-nano-banana-3',
    },
    {
      type: 'GENERIC',
      status: 'ERROR',
      created_at: new Date(base + 3_000).toISOString(),
      content: 'Command exited with code 2.\nEncountered error in step execution: image failed to generate: transport error (Internal, HTTP 500): INTERNAL',
    },
    {
      type: 'GENERIC',
      status: 'ERROR',
      created_at: new Date(base + 4_000).toISOString(),
      content: 'Encountered error in step execution: target text missing: image generation quota exceeded (ResourceExhausted, HTTP 429): reset after 4h44m39s',
    },
  ], base + 4_000);

  const tracker = createNanoBananaTracker({ directory: brainDir, scanThrottleMs: 0 });
  const clean = tracker.readCurrent(base + 10_000);
  assert.equal(clean.state, 'ready');
  assert.equal(clean.recentCalls5h, 0);

  // Parallel [update_focus, generate_image] where update_focus returns DONE and generate_image returns 503
  // at the same timestamp, followed by a second call that finishes 75s later (must NOT double-count)
  const callAt = base + 30_000;
  writeTranscript(brainDir, 'conv-parallel-503', [
    {
      type: 'PLANNER_RESPONSE',
      created_at: new Date(callAt).toISOString(),
      tool_calls: [{ name: 'update_focus' }, { name: 'generate_image' }],
    },
    {
      type: 'GENERIC',
      status: 'DONE',
      created_at: new Date(callAt).toISOString(),
      content: 'OK',
    },
    {
      type: 'GENERIC',
      status: 'ERROR',
      created_at: new Date(callAt).toISOString(),
      content: 'Encountered error in step execution: image failed to generate: transport error (Unavailable, HTTP 503): No capacity available for model gemini-nano-banana-3 on the server',
    },
  ], callAt);

  const busy = tracker.readCurrent(callAt + 30_000);
  assert.equal(busy.state, 'server_busy');
  assert.equal(busy.httpStatus, 503);
  assert.equal(busy.recentCalls5h, 1);

  // Long-running single generate_image call (>60s) counts exactly once
  const longBrainDir = makeBrainDir(t);
  writeTranscript(longBrainDir, 'conv-long-call', [
    {
      type: 'PLANNER_RESPONSE',
      created_at: new Date(base).toISOString(),
      tool_calls: [{ name: 'generate_image' }],
    },
    {
      type: 'GENERIC',
      status: 'DONE',
      created_at: new Date(base + 75_000).toISOString(),
      content: 'Saved generated image successfully.',
    },
  ], base + 75_000);
  const longTracker = createNanoBananaTracker({ directory: longBrainDir, scanThrottleMs: 0 });
  assert.equal(longTracker.readCurrent(base + 80_000).recentCalls5h, 1);
});

test('merges newer transcript.jsonl tail steps when transcript_full.jsonl lags behind', (t) => {
  const brainDir = makeBrainDir(t);
  const t0 = Date.parse('2026-12-26T02:00:00.000Z');
  const t1 = t0 + 30_000;

  writeTranscript(brainDir, 'conv-merge-lag', [
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(t0).toISOString(),
      content: 'Ready to generate.',
    },
  ], t0, 'transcript_full.jsonl');

  writeTranscript(brainDir, 'conv-merge-lag', [
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(t0).toISOString(),
      content: 'Ready to generate.',
    },
    {
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(t1).toISOString(),
      tool_calls: [{ name: 'generate_image' }],
    },
    {
      step_index: 3,
      type: 'GENERIC',
      status: 'ERROR',
      created_at: new Date(t1 + 2_000).toISOString(),
      content: 'Encountered error in step execution: image failed to generate: transport error (Unavailable, HTTP 503): No capacity available for model gemini-nano-banana-3 on the server',
    },
  ], t1 + 2_000, 'transcript.jsonl');

  const tracker = createNanoBananaTracker({ directory: brainDir, scanThrottleMs: 0 });
  const status = tracker.readCurrent(t1 + 10_000);
  assert.equal(status.state, 'server_busy');
  assert.equal(status.httpStatus, 503);
  assert.equal(status.recentCalls5h, 1);
});

test('prefers header Completed At timestamp over created_at on tool result steps', (t) => {
  const brainDir = makeBrainDir(t);
  const startAt = Date.parse('2026-12-26T03:00:00.000Z');
  const completedAt = startAt + 25_000;

  writeTranscript(brainDir, 'conv-completed-at', [
    {
      type: 'PLANNER_RESPONSE',
      created_at: new Date(startAt - 1_000).toISOString(),
      tool_calls: [{ name: 'generate_image' }],
    },
    {
      type: 'GENERIC',
      status: 'ERROR',
      created_at: new Date(startAt).toISOString(),
      content: `Created At: ${new Date(startAt).toISOString()}\nCompleted At: ${new Date(completedAt).toISOString()}\nEncountered error in step execution: image generation quota exceeded, try again later: transport error (ResourceExhausted, HTTP 429): Your quota will reset after 4h0m0s.`,
    },
  ], completedAt);

  const tracker = createNanoBananaTracker({ directory: brainDir, scanThrottleMs: 0 });
  const status = tracker.readCurrent(completedAt + 10_000);
  assert.equal(status.state, 'quota_reached');
  assert.equal(status.lastEventAt, new Date(completedAt).toISOString());
  assert.equal(status.resetAt, new Date(completedAt + 4 * 3_600_000).toISOString());
});

test('auto-expires stale busy/error/blocked states client-side and ticks relative age elements', () => {
  const eventAt = Date.parse('2026-12-26T03:00:00.000Z');
  const busy = {
    state: 'server_busy' as const,
    model: 'gemini-nano-banana-3',
    httpStatus: 503,
    lastEventAt: new Date(eventAt).toISOString(),
    recentCalls5h: 1,
    etag: 'busy-1',
  };
  const err = {
    state: 'error' as const,
    httpStatus: 500,
    errorCode: 'INTERNAL',
    lastEventAt: new Date(eventAt).toISOString(),
    recentCalls5h: 1,
    etag: 'err-1',
  };
  const blocked = {
    state: 'blocked' as const,
    errorCode: 'IMAGE_SAFETY',
    lastEventAt: new Date(eventAt).toISOString(),
    recentCalls5h: 1,
    etag: 'blk-1',
  };

  // Active before TTL
  const activeBusyHtml = renderNanoBananaFooter(busy, eventAt + 30_000);
  assert.ok(activeBusyHtml.includes('Server busy · 503'));
  assert.ok(activeBusyHtml.includes(`data-nb-age="${busy.lastEventAt}"`));
  assert.ok(activeBusyHtml.includes(`data-nb-ttl="${15 * 60_000}"`));
  assert.ok(renderNanoBananaPillDot(busy, eventAt + 30_000).includes('is-warning is-pulse'));

  // Auto-expired after TTL
  assert.ok(renderNanoBananaFooter(busy, eventAt + 15 * 60_000).includes('is-ready'));
  assert.equal(renderNanoBananaPillDot(busy, eventAt + 15 * 60_000), '');
  assert.ok(renderNanoBananaFooter(err, eventAt + 10 * 60_000).includes('is-ready'));
  assert.equal(renderNanoBananaPillDot(err, eventAt + 10 * 60_000), '');
  assert.ok(renderNanoBananaFooter(blocked, eventAt + 10 * 60_000).includes('is-ready'));

  // Relative age ticker updates text and signals expiry at TTL
  const mockEl = {
    dataset: { nbAge: busy.lastEventAt, nbTtl: String(15 * 60_000) },
    textContent: 'just now' as string | null,
  };
  const mockRoot = { querySelectorAll: () => [mockEl] };
  assert.equal(tickNanoBananaAgeElements(mockRoot, eventAt + 2 * 60_000), false);
  assert.equal(mockEl.textContent, '2m ago');
  assert.equal(tickNanoBananaAgeElements(mockRoot, eventAt + 15 * 60_000), true);
});

test('parseDurationMs handles fractional seconds, milliseconds, and rejects invalid suffixes', () => {
  assert.equal(parseDurationMs('4h44m39.5s'), Math.round((4 * 3600 + 44 * 60 + 39.5) * 1000));
  assert.equal(parseDurationMs('12.5s'), 12_500);
  assert.equal(parseDurationMs('500ms'), 500);
  assert.equal(parseDurationMs('1500ms'), 1500);
  assert.equal(parseDurationMs('1s250ms'), 1250);
  assert.equal(parseDurationMs('500mx'), null);
  assert.equal(parseDurationMs('10msx'), null);
  assert.equal(parseDurationMs('0ms'), null);
});

test('detects fractional-second and countdown-less 429s with errorTtlMs expiry and client age/TTL UI', (t) => {
  const brainDir = makeBrainDir(t);
  const t0 = Date.parse('2026-12-26T04:00:00.000Z');

  // Fractional-second image_bucket 429
  writeTranscript(brainDir, 'conv-frac-429', [
    {
      type: 'GENERIC',
      status: 'ERROR',
      created_at: new Date(t0).toISOString(),
      content: 'Encountered error in step execution: image generation quota exceeded, try again later: transport error (ResourceExhausted, HTTP 429): Your quota will reset after 1m12.5s.',
    },
  ], t0);
  const tracker = createNanoBananaTracker({ directory: brainDir, scanThrottleMs: 0 });
  const frac = tracker.readCurrent(t0 + 1_000);
  assert.equal(frac.state, 'quota_reached');
  assert.equal(frac.resetAt, new Date(t0 + 72_500).toISOString());
  assert.equal(tracker.readCurrent(t0 + 73_000).state, 'ready');

  // Countdown-less image_bucket 429
  const t1 = t0 + 120_000;
  writeTranscript(brainDir, 'conv-nocount-img', [
    {
      type: 'GENERIC',
      status: 'ERROR',
      created_at: new Date(t1).toISOString(),
      content: 'Encountered error in step execution: image generation quota exceeded: RESOURCE_EXHAUSTED (code 429): Capacity exhausted.',
    },
  ], t1);
  const noCountImg = tracker.readCurrent(t1 + 60_000);
  assert.equal(noCountImg.state, 'quota_reached');
  assert.equal(noCountImg.quotaScope, 'image_bucket');
  assert.equal(noCountImg.resetAt, undefined);
  assert.equal(tracker.readCurrent(t1 + 10 * 60_000).state, 'ready');

  // Client-side countdown-less 429 rendering and TTL expiry
  const footerHtml = renderNanoBananaFooter(noCountImg, t1 + 2 * 60_000);
  assert.ok(footerHtml.includes('Quota reached'));
  assert.ok(footerHtml.includes(`data-nb-age="${new Date(t1).toISOString()}"`));
  assert.ok(footerHtml.includes(`data-nb-ttl="${10 * 60_000}"`));
  assert.ok(footerHtml.includes('2m ago'));
  assert.equal(resolveEffectiveStatus(noCountImg, t1 + 10 * 60_000).state, 'ready');
  assert.ok(renderNanoBananaFooter(noCountImg, t1 + 10 * 60_000).includes('is-ready'));

  // Countdown-less baseline 429
  const t2 = t1 + 20 * 60_000;
  writeTranscript(brainDir, 'conv-nocount-base', [
    {
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM',
      created_at: new Date(t2 + 5_000).toISOString(),
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${new Date(t2).toISOString()} sender=system priority=MESSAGE_PRIORITY_HIGH content=The subagent Gen (image-generator) with id "abc" encountered an error: RESOURCE_EXHAUSTED (code 429): Individual quota reached.\n</SYSTEM_MESSAGE>`,
    },
  ], t2 + 5_000);
  const noCountBase = tracker.readCurrent(t2 + 30_000);
  assert.equal(noCountBase.state, 'quota_reached');
  assert.equal(noCountBase.quotaScope, 'baseline');
  assert.equal(noCountBase.resetAt, undefined);
  assert.equal(tracker.readCurrent(t2 + 10 * 60_000).state, 'ready');
});

test('extracts non-default model name from HTTP 503 capacity error', (t) => {
  const brainDir = makeBrainDir(t);
  const t0 = Date.parse('2026-12-26T05:00:00.000Z');
  writeTranscript(brainDir, 'conv-503-model', [
    {
      type: 'GENERIC',
      status: 'ERROR',
      created_at: new Date(t0).toISOString(),
      content: 'Encountered error in step execution: image failed to generate: transport error (Unavailable, HTTP 503): No capacity available for model gemini-nano-banana-4 on the server: UNAVAILABLE (code 503)',
    },
  ], t0);
  const tracker = createNanoBananaTracker({ directory: brainDir, scanThrottleMs: 0 });
  const busy = tracker.readCurrent(t0 + 1_000);
  assert.equal(busy.state, 'server_busy');
  assert.equal(busy.model, 'gemini-nano-banana-4');
  assert.ok(busy.detail?.includes('gemini-nano-banana-4'));

  const t1 = t0 + 60_000;
  writeTranscript(brainDir, 'conv-503-model-2', [
    {
      type: 'GENERIC',
      status: 'ERROR',
      created_at: new Date(t1).toISOString(),
      content: 'Encountered error in step execution: image failed to generate: UNAVAILABLE (code 503): No capacity available for model gemini-3-pro-image.',
    },
  ], t1);
  assert.equal(tracker.readCurrent(t1 + 1_000).model, 'gemini-3-pro-image');
});

test('FIFO queue matches tool_call_id, call_id, id, out-of-order tool_name, anonymous image error, and TOOL_OUTPUT/TOOL_RESPONSE', (t) => {
  const brainDir = makeBrainDir(t);
  const base = Date.parse('2026-12-26T06:00:00.000Z');
  writeTranscript(brainDir, 'conv-id-matching', [
    {
      type: 'PLANNER_RESPONSE',
      created_at: new Date(base).toISOString(),
      tool_calls: [
        { name: 'read_file', id: 'tc-1' },
        { name: 'generate_image', call_id: 'tc-2' },
        { name: 'edit_file', tool_call_id: 'tc-3' },
        { name: 'generate_image', id: 'tc-4' },
      ],
    },
    {
      type: 'TOOL_OUTPUT',
      status: 'ERROR',
      tool_call_id: 'tc-1',
      created_at: new Date(base + 1_000).toISOString(),
      content: 'Encountered error in step execution: image generation quota exceeded (ResourceExhausted, HTTP 429): reset after 4h0m0s',
    },
    {
      type: 'TOOL_RESPONSE',
      status: 'DONE',
      id: 'tc-4',
      created_at: new Date(base + 2_000).toISOString(),
      content: 'Saved image 4.',
    },
    {
      type: 'TOOL_RESULT',
      status: 'ERROR',
      call_id: 'tc-2',
      created_at: new Date(base + 3_000).toISOString(),
      content: 'Encountered error in step execution: image failed to generate: IMAGE_SAFETY',
    },
    {
      type: 'GENERIC',
      status: 'DONE',
      tool_name: 'edit_file',
      created_at: new Date(base + 4_000).toISOString(),
      content: 'Edited.',
    },
  ], base + 4_000);

  const tracker = createNanoBananaTracker({ directory: brainDir, scanThrottleMs: 0 });
  const res = tracker.readCurrent(base + 10_000);
  assert.equal(res.state, 'blocked');
  assert.equal(res.errorCode, 'IMAGE_SAFETY');
  assert.equal(res.recentCalls5h, 2);

  // Out-of-order anonymous image error paired with queued generate_image does not double-count
  const brain2 = makeBrainDir(t);
  writeTranscript(brain2, 'conv-anon-ooo', [
    {
      type: 'PLANNER_RESPONSE',
      created_at: new Date(base).toISOString(),
      tool_calls: [{ name: 'update_focus' }, { name: 'generate_image' }],
    },
    {
      type: 'GENERIC',
      status: 'ERROR',
      created_at: new Date(base + 5_000).toISOString(),
      content: 'Encountered error in step execution: image failed to generate: transport error (Unavailable, HTTP 503): No capacity available for model gemini-nano-banana-3',
    },
    {
      type: 'GENERIC',
      status: 'DONE',
      created_at: new Date(base + 6_000).toISOString(),
      content: 'Focus updated.',
    },
  ], base + 6_000);
  const tracker2 = createNanoBananaTracker({ directory: brain2, scanThrottleMs: 0 });
  const res2 = tracker2.readCurrent(base + 10_000);
  assert.equal(res2.state, 'server_busy');
  assert.equal(res2.recentCalls5h, 1);
});

test('undated transcript steps keep stable timestamps across appends and later dated rows', (t) => {
  const brainDir = makeBrainDir(t);
  const t0 = Date.parse('2026-12-26T07:00:00.000Z');
  const convSteps = [
    {
      step_index: 1,
      type: 'GENERIC',
      status: 'ERROR',
      content: 'Encountered error in step execution: image failed to generate: transport error (Unavailable, HTTP 503): No capacity available for model gemini-nano-banana-3',
    },
  ];
  writeTranscript(brainDir, 'conv-undated', convSteps, t0);
  const tracker = createNanoBananaTracker({ directory: brainDir, scanThrottleMs: 0 });
  const first = tracker.readCurrent(t0 + 10_000);
  assert.equal(first.state, 'server_busy');
  assert.equal(first.lastEventAt, new Date(t0).toISOString());

  // Append a later dated step and bump file mtime by 30 minutes
  const tLater = t0 + 30 * 60_000;
  writeTranscript(
    brainDir,
    'conv-undated',
    [
      ...convSteps,
      {
        step_index: 2,
        type: 'USER_INPUT',
        created_at: new Date(tLater).toISOString(),
        content: 'Just checking in.',
      },
    ],
    tLater,
  );
  const afterAppend = tracker.readCurrent(tLater + 1_000);
  assert.equal(afterAppend.state, 'ready');
  assert.equal(afterAppend.lastEventAt, new Date(t0).toISOString());
});

test('mergeTranscriptSteps preserves same-second rows, compares mixed timezones by epoch ms, and restores truncated_fields', (t) => {
  const brainDir = makeBrainDir(t);
  const t0 = Date.parse('2026-12-26T08:00:00.000Z');

  // Same-second tail without step_index
  writeTranscript(
    brainDir,
    'conv-same-sec',
    [{ type: 'PLANNER_RESPONSE', created_at: '2026-12-26T08:00:00Z', tool_calls: [{ name: 'generate_image' }] }],
    t0,
    'transcript_full.jsonl',
  );
  writeTranscript(
    brainDir,
    'conv-same-sec',
    [
      { type: 'PLANNER_RESPONSE', created_at: '2026-12-26T08:00:00Z', tool_calls: [{ name: 'generate_image' }] },
      {
        type: 'GENERIC',
        status: 'ERROR',
        created_at: '2026-12-26T08:00:00Z',
        content: 'Encountered error in step execution: image failed to generate: transport error (Unavailable, HTTP 503): No capacity available for model gemini-nano-banana-3',
      },
    ],
    t0 + 1_000,
    'transcript.jsonl',
  );
  const tracker = createNanoBananaTracker({ directory: brainDir, scanThrottleMs: 0 });
  assert.equal(tracker.readCurrent(t0 + 5_000).state, 'server_busy');

  // Mixed timezone offset epoch comparison (08:00:00Z < 16:00:05+08:00 == 08:00:05Z)
  const brainTz = makeBrainDir(t);
  writeTranscript(
    brainTz,
    'conv-tz',
    [{ type: 'PLANNER_RESPONSE', created_at: '2026-12-26T08:00:00Z', content: 'start' }],
    t0,
    'transcript_full.jsonl',
  );
  writeTranscript(
    brainTz,
    'conv-tz',
    [
      { type: 'PLANNER_RESPONSE', created_at: '2026-12-26T08:00:00Z', content: 'start' },
      {
        type: 'GENERIC',
        status: 'ERROR',
        created_at: '2026-12-26T16:00:05+08:00',
        content: 'Encountered error in step execution: image failed to generate: transport error (Internal, HTTP 500): INTERNAL',
      },
    ],
    t0 + 5_000,
    'transcript.jsonl',
  );
  const tzStatus = createNanoBananaTracker({ directory: brainTz, scanThrottleMs: 0 }).readCurrent(t0 + 10_000);
  assert.equal(tzStatus.state, 'error');
  assert.equal(tzStatus.lastEventAt, new Date(t0 + 5_000).toISOString());

  // truncated_fields restored from last full step when compact overwrites overlapping step_index
  const brainTrunc = makeBrainDir(t);
  writeTranscript(
    brainTrunc,
    'conv-trunc-restore',
    [
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'ERROR',
        created_at: new Date(t0).toISOString(),
        content: 'Encountered error in step execution: image generation quota exceeded, try again later: transport error (ResourceExhausted, HTTP 429): Your quota will reset after 2h0m0s.',
      },
    ],
    t0,
    'transcript_full.jsonl',
  );
  writeTranscript(
    brainTrunc,
    'conv-trunc-restore',
    [
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'ERROR',
        created_at: new Date(t0).toISOString(),
        content: 'Encountered error in step execution: image...',
        truncated_fields: ['content'],
      },
    ],
    t0 + 2_000,
    'transcript.jsonl',
  );
  const truncStatus = createNanoBananaTracker({ directory: brainTrunc, scanThrottleMs: 0 }).readCurrent(t0 + 5_000);
  assert.equal(truncStatus.state, 'quota_reached');
  assert.equal(truncStatus.resetAt, new Date(t0 + 2 * 3_600_000).toISOString());
});

test('fallbackQuota restores active 429 after newer 503 expires, enforces per-scope precedence, and clears on success', (t) => {
  const brainDir = makeBrainDir(t);
  const t0 = Date.parse('2026-12-26T09:00:00.000Z');
  writeTranscript(brainDir, 'conv-precedence', [
    {
      type: 'GENERIC',
      status: 'ERROR',
      created_at: new Date(t0).toISOString(),
      content: 'Encountered error in step execution: image generation quota exceeded: transport error (ResourceExhausted, HTTP 429): Your quota will reset after 4h0m0s.',
    },
    {
      type: 'GENERIC',
      status: 'ERROR',
      created_at: new Date(t0 + 60_000).toISOString(),
      content: 'Encountered error in step execution: image failed to generate: transport error (Unavailable, HTTP 503): No capacity available for model gemini-nano-banana-3',
    },
  ], t0 + 60_000);

  const tracker = createNanoBananaTracker({ directory: brainDir, scanThrottleMs: 0 });
  const busy = tracker.readCurrent(t0 + 2 * 60_000);
  assert.equal(busy.state, 'server_busy');
  assert.equal(busy.fallbackQuota?.state, 'quota_reached');
  assert.equal(busy.fallbackQuota?.resetAt, new Date(t0 + 4 * 3_600_000).toISOString());

  // Client-side TTL expiry restores fallbackQuota
  const clientRestored = resolveEffectiveStatus(busy, t0 + 16 * 60_000);
  assert.equal(clientRestored.state, 'quota_reached');
  assert.equal(clientRestored.resetAt, new Date(t0 + 4 * 3_600_000).toISOString());
  assert.ok(renderNanoBananaFooter(busy, t0 + 16 * 60_000).includes('Quota reached'));
  assert.ok(renderNanoBananaPillDot(busy, t0 + 16 * 60_000).includes('is-error is-pulse'));

  // Server-side expiry also restores active 429
  const serverRestored = tracker.readCurrent(t0 + 16 * 60_000);
  assert.equal(serverRestored.state, 'quota_reached');

  // Newer shorter 429 supersedes older longer 429 in the same scope
  writeTranscript(brainDir, 'conv-supersede', [
    {
      type: 'GENERIC',
      status: 'ERROR',
      created_at: new Date(t0 + 120_000).toISOString(),
      content: 'Encountered error in step execution: image generation quota exceeded: transport error (ResourceExhausted, HTTP 429): Your quota will reset after 1h0m0s.',
    },
  ], t0 + 120_000);
  const superseded = tracker.readCurrent(t0 + 16 * 60_000);
  assert.equal(superseded.state, 'quota_reached');
  assert.equal(superseded.resetAt, new Date(t0 + 120_000 + 3_600_000).toISOString());

  // Newer success clears both image_bucket and baseline quotas
  writeTranscript(brainDir, 'conv-clear', [
    {
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM',
      created_at: new Date(t0 + 180_000).toISOString(),
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${new Date(t0 + 180_000).toISOString()} sender=system priority=MESSAGE_PRIORITY_HIGH content=The subagent Gen (image-generator) with id "x" encountered an error: RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 3h0m0s.\n</SYSTEM_MESSAGE>`,
    },
    {
      type: 'PLANNER_RESPONSE',
      created_at: new Date(t0 + 240_000).toISOString(),
      tool_calls: [{ name: 'generate_image' }],
    },
    {
      type: 'GENERIC',
      status: 'DONE',
      created_at: new Date(t0 + 245_000).toISOString(),
      content: 'Saved image.',
    },
  ], t0 + 245_000);
  assert.equal(tracker.readCurrent(t0 + 300_000).state, 'ready');
});

test('retains 8h 429 across restarts with statePath, respects cleared watermark, locks/retries writes, and picks up external updates', (t) => {
  const brainDir = makeBrainDir(t);
  const stateDir = makeBrainDir(t);
  const statePath = path.join(stateDir, 'nano-banana-state.json');
  const t0 = Date.parse('2026-12-26T00:00:00.000Z');
  const tNow = t0 + 7 * 3_600_000; // 7h later (>6h lookback)

  writeTranscript(brainDir, 'conv-8h-quota', [
    {
      type: 'GENERIC',
      status: 'ERROR',
      created_at: new Date(t0).toISOString(),
      content: 'Encountered error in step execution: image generation quota exceeded: transport error (ResourceExhausted, HTTP 429): Your quota will reset after 8h0m0s.',
    },
  ], t0);

  // Cold tracker performs 48h recovery scan and persists quota to statePath
  const t1Tracker = createNanoBananaTracker({ directory: brainDir, statePath, scanThrottleMs: 0 });
  const first = t1Tracker.readCurrent(tNow);
  assert.equal(first.state, 'quota_reached');
  assert.equal(first.resetAt, new Date(t0 + 8 * 3_600_000).toISOString());
  assert.ok(fs.existsSync(statePath));

  // Second cold tracker uses persisted statePath without reading transcript files
  let readCalls = 0;
  const t2Tracker = createNanoBananaTracker({
    directory: brainDir,
    statePath,
    scanThrottleMs: 0,
    readFile: (p, enc) => {
      readCalls += 1;
      return fs.readFileSync(p, enc);
    },
  });
  assert.equal(t2Tracker.readCurrent(tNow).state, 'quota_reached');
  assert.equal(readCalls, 0);

  // Recovery conversation clears quota and watermark prevents resurrection after it ages out
  const tRecover = tNow + 10_000;
  writeTranscript(brainDir, 'conv-recover', [
    {
      type: 'PLANNER_RESPONSE',
      created_at: new Date(tRecover - 1_000).toISOString(),
      tool_calls: [{ name: 'generate_image' }],
    },
    {
      type: 'GENERIC',
      status: 'DONE',
      created_at: new Date(tRecover).toISOString(),
      content: 'Generated image OK.',
    },
  ], tRecover);
  assert.equal(t1Tracker.readCurrent(tRecover + 1_000).state, 'ready');

  // Corrupt statePath triggers 48h recovery scan
  fs.writeFileSync(statePath, '{not valid json', 'utf8');
  const tCorrupt = createNanoBananaTracker({ directory: brainDir, statePath, scanThrottleMs: 0 });
  assert.equal(tCorrupt.readCurrent(tRecover + 1_000).state, 'ready');

  // Lock timeout leaves persistDirty=true so next call retries, while preserving other scopes
  let allowLock = false;
  let storeObj: Record<string, unknown> = { version: 1, scopes: { 'other-scope': { quotas: [], updatedAt: t0 } } };
  const tLock = createNanoBananaTracker({
    directory: brainDir,
    statePath: path.join(stateDir, 'custom.json'),
    scanThrottleMs: 0,
    readState: () => storeObj,
    writeState: (_p, data) => {
      storeObj = data as Record<string, unknown>;
    },
    lockState: (_p, fn) => (allowLock ? fn() : false),
  });
  assert.equal(tLock.readCurrent(tNow).state, 'ready');
  allowLock = true;
  assert.equal(tLock.readCurrent(tNow + 1_000).state, 'ready');
  assert.ok((storeObj.scopes as Record<string, unknown>)['other-scope']);

  // External state file update is picked up by a warm tracker
  const extBrain = makeBrainDir(t);
  const extStatePath = path.join(stateDir, 'ext.json');
  const warm = createNanoBananaTracker({ directory: extBrain, statePath: extStatePath, scanThrottleMs: 60_000 });
  assert.equal(warm.readCurrent(tNow).state, 'ready');
  const extReset = new Date(tNow + 2 * 3_600_000).toISOString();
  fs.writeFileSync(
    extStatePath,
    JSON.stringify({
      version: 1,
      scopes: {
        [extBrain]: {
          quotas: [
            {
              kind: 'quota_reached',
              at: tNow,
              quotaScope: 'image_bucket',
              httpStatus: 429,
              errorCode: 'RESOURCE_EXHAUSTED',
              resetAt: extReset,
              detail: 'Image quota exhausted (HTTP 429 RESOURCE_EXHAUSTED)',
            },
          ],
          updatedAt: tNow,
        },
      },
    }),
    'utf8',
  );
  const extFuture = new Date(tNow + 5_000);
  fs.utimesSync(extStatePath, extFuture, extFuture);
  const pickedUp = warm.readCurrent(tNow + 5_000);
  assert.equal(pickedUp.state, 'quota_reached');
  assert.equal(pickedUp.resetAt, extReset);
});

test('compact-first skips transcript_full.jsonl for non-image chats and reads it on truncated errors or unindexed compact', (t) => {
  const brainDir = makeBrainDir(t);
  const t0 = Date.parse('2026-12-26T10:00:00.000Z');
  writeTranscript(
    brainDir,
    'conv-clean-indexed',
    [{ step_index: 0, type: 'USER_INPUT', created_at: new Date(t0).toISOString(), content: 'hello' }],
    t0,
    'transcript_full.jsonl',
  );
  writeTranscript(
    brainDir,
    'conv-clean-indexed',
    [{ step_index: 0, type: 'USER_INPUT', created_at: new Date(t0).toISOString(), content: 'hello' }],
    t0 + 1_000,
    'transcript.jsonl',
  );

  writeTranscript(
    brainDir,
    'conv-trunc-err',
    [
      {
        step_index: 0,
        type: 'GENERIC',
        status: 'ERROR',
        created_at: new Date(t0).toISOString(),
        content: 'Encountered error in step execution: image failed to generate: transport error (Unavailable, HTTP 503): No capacity available for model gemini-nano-banana-3',
      },
    ],
    t0,
    'transcript_full.jsonl',
  );
  writeTranscript(
    brainDir,
    'conv-trunc-err',
    [
      {
        step_index: 0,
        type: 'GENERIC',
        status: 'ERROR',
        created_at: new Date(t0).toISOString(),
        content: 'short...',
        truncated_fields: ['content'],
      },
    ],
    t0 + 1_000,
    'transcript.jsonl',
  );

  const readPaths: string[] = [];
  const tracker = createNanoBananaTracker({
    directory: brainDir,
    scanThrottleMs: 0,
    readFile: (p, enc) => {
      readPaths.push(p);
      return fs.readFileSync(p, enc);
    },
  });
  assert.equal(tracker.readCurrent(t0 + 5_000).state, 'server_busy');
  // Non-empty transcript_full.jsonl is never skipped solely based on a valid compact prefix.
  assert.ok(readPaths.some((p) => p.includes('conv-clean-indexed') && p.endsWith('transcript_full.jsonl')));
  assert.ok(readPaths.some((p) => p.includes('conv-trunc-err') && p.endsWith('transcript_full.jsonl')));

  // Compact-only conversation (no full file) still succeeds without error.
  const brainCompactOnly = makeBrainDir(t);
  writeTranscript(
    brainCompactOnly,
    'conv-compact-only',
    [{ step_index: 0, type: 'USER_INPUT', created_at: new Date(t0).toISOString(), content: 'hi' }],
    t0,
    'transcript.jsonl',
  );
  assert.equal(createNanoBananaTracker({ directory: brainCompactOnly, scanThrottleMs: 0 }).readCurrent(t0 + 5_000).state, 'ready');

  // Unindexed compact never skips full
  const brain2 = makeBrainDir(t);
  writeTranscript(
    brain2,
    'conv-unindexed',
    [
      {
        type: 'GENERIC',
        status: 'ERROR',
        created_at: new Date(t0).toISOString(),
        content: 'Encountered error in step execution: image failed to generate: transport error (Internal, HTTP 500): INTERNAL',
      },
    ],
    t0,
    'transcript_full.jsonl',
  );
  writeTranscript(
    brain2,
    'conv-unindexed',
    [{ type: 'USER_INPUT', created_at: new Date(t0 + 1_000).toISOString(), content: 'hi' }],
    t0 + 1_000,
    'transcript.jsonl',
  );
  assert.equal(createNanoBananaTracker({ directory: brain2, scanThrottleMs: 0 }).readCurrent(t0 + 5_000).state, 'error');
});

test('reuses activeEntries past 64 conversations, preserves summaries on read failures, and isolates custom home', (t) => {
  const brainDir = makeBrainDir(t);
  const t0 = Date.parse('2026-12-26T11:00:00.000Z');
  for (let i = 0; i < 70; i += 1) {
    writeTranscript(
      brainDir,
      `conv-${i}`,
      [{ step_index: 0, type: 'USER_INPUT', created_at: new Date(t0).toISOString(), content: `chat ${i}` }],
      t0,
    );
  }
  let reads = 0;
  const tracker = createNanoBananaTracker({
    directory: brainDir,
    scanThrottleMs: 0,
    readFile: (p, enc) => {
      reads += 1;
      return fs.readFileSync(p, enc);
    },
  });
  tracker.readCurrent(t0 + 1_000);
  const firstReads = reads;
  assert.equal(firstReads, 70);
  tracker.readCurrent(t0 + 2_000);
  assert.equal(reads, firstReads);

  // Transient read failure preserves previous good summary
  const failBrain = makeBrainDir(t);
  const file = writeTranscript(
    failBrain,
    'conv-flaky',
    [
      {
        step_index: 0,
        type: 'GENERIC',
        status: 'ERROR',
        created_at: new Date(t0).toISOString(),
        content: 'Encountered error in step execution: image failed to generate: transport error (Unavailable, HTTP 503): No capacity available for model gemini-nano-banana-3',
      },
    ],
    t0,
  );
  let shouldFail = false;
  const flakyTracker = createNanoBananaTracker({
    directory: failBrain,
    scanThrottleMs: 0,
    readFile: (p, enc) => {
      if (shouldFail) throw new Error('EACCES');
      return fs.readFileSync(p, enc);
    },
  });
  assert.equal(flakyTracker.readCurrent(t0 + 1_000).state, 'server_busy');
  shouldFail = true;
  const dt = new Date(t0 + 2_000);
  fs.utimesSync(file, dt, dt);
  assert.equal(flakyTracker.readCurrent(t0 + 3_000).state, 'server_busy');

  // Custom home ignores ANTIGRAVITY_EXECUTABLE_DATA_DIR
  const customHome = makeBrainDir(t);
  const otherAppData = makeBrainDir(t);
  writeTranscript(
    path.join(otherAppData, 'brain'),
    'conv-leak',
    [
      {
        type: 'GENERIC',
        status: 'ERROR',
        created_at: new Date(t0).toISOString(),
        content: 'Encountered error in step execution: image failed to generate: transport error (Unavailable, HTTP 503): No capacity available for model gemini-nano-banana-3',
      },
    ],
    t0,
  );
  const prevExecDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = path.join(otherAppData, 'sidecar_data', 'x');
  try {
    const isolated = createNanoBananaTracker({ home: customHome, scanThrottleMs: 0 });
    assert.equal(isolated.readCurrent(t0 + 1_000).state, 'ready');
  } finally {
    if (prevExecDataDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevExecDataDir;
  }
});

test('async API guards against stale scans, queues trailing refreshes, keeps scope, and survives oversized durations', async (t) => {
  const brainDir = makeBrainDir(t);
  const t0 = Date.parse('2026-12-26T12:00:00.000Z');
  writeTranscript(
    brainDir,
    'conv-race',
    [{ step_index: 0, type: 'USER_INPUT', created_at: new Date(t0).toISOString(), content: 'hi' }],
    t0,
  );

  let releaseFullRead!: () => void;
  let markFullReadStarted!: () => void;
  const fullReadBlocked = new Promise<void>((resolve) => {
    releaseFullRead = resolve;
  });
  const fullReadStarted = new Promise<void>((resolve) => {
    markFullReadStarted = resolve;
  });
  let paused = false;

  const tracker = createNanoBananaTracker({
    directory: brainDir,
    scanThrottleMs: 60_000,
    readFileAsync: async (p, enc) => {
      if (!paused) {
        paused = true;
        // Capture stale bytes BEFORE waiting so the test genuinely exercises stale-scan rejection.
        const staleBytes = await fs.promises.readFile(p, enc);
        markFullReadStarted();
        await fullReadBlocked;
        return staleBytes;
      }
      return fs.promises.readFile(p, enc);
    },
  });

  // Start a slow full scan while file has no error yet
  const scanPromise = tracker.refreshAsync(t0 + 1_000);
  await fullReadStarted;

  // Write a 503 and run a targeted refresh that finishes before the slow full scan
  writeTranscript(
    brainDir,
    'conv-race',
    [
      { step_index: 0, type: 'USER_INPUT', created_at: new Date(t0).toISOString(), content: 'hi' },
      {
        step_index: 1,
        type: 'GENERIC',
        status: 'ERROR',
        created_at: new Date(t0 + 2_000).toISOString(),
        content: 'Encountered error in step execution: image failed to generate: transport error (Unavailable, HTTP 503): No capacity available for model gemini-nano-banana-3',
      },
    ],
    t0 + 2_000,
  );
  const targeted = await tracker.refreshConversationAsync('conv-race', t0 + 3_000);
  assert.equal(targeted.state, 'server_busy');

  releaseFullRead();
  const afterScan = await scanPromise;
  assert.equal(afterScan.state, 'server_busy');

  // Oversized reset duration never throws RangeError
  const hugeBrain = makeBrainDir(t);
  writeTranscript(
    hugeBrain,
    'conv-huge-dur',
    [
      {
        type: 'GENERIC',
        status: 'ERROR',
        created_at: new Date(t0).toISOString(),
        content: 'Encountered error in step execution: image generation quota exceeded: transport error (ResourceExhausted, HTTP 429): Your quota will reset after 9999999999999h.',
      },
    ],
    t0,
  );
  const hugeStatus = await createNanoBananaTracker({ directory: hugeBrain }).refreshAsync(t0 + 1_000);
  assert.equal(hugeStatus.state, 'quota_reached');
  assert.equal(hugeStatus.resetAt, undefined);

  // Argumentless refreshAsync preserves previously selected appDataDir scope
  const appDataDir = makeBrainDir(t);
  writeTranscript(
    path.join(appDataDir, 'brain'),
    'conv-scoped',
    [
      {
        type: 'GENERIC',
        status: 'ERROR',
        created_at: new Date(t0).toISOString(),
        content: 'Encountered error in step execution: image failed to generate: transport error (Unavailable, HTTP 503): No capacity available for model gemini-nano-banana-3',
      },
    ],
    t0,
  );
  const scopedTracker = createNanoBananaTracker({ scanThrottleMs: 60_000 });
  const initialScoped = scopedTracker.readCached(t0 + 1_000, 'conv-scoped', 'etag-1', appDataDir);
  assert.equal(initialScoped.state, 'server_busy');
  const refreshedScoped = await scopedTracker.refreshAsync(t0 + 2_000);
  assert.equal(refreshedScoped.state, 'server_busy');

  // Concurrent refreshConversationAsync queues a trailing read for newer activity
  const qBrain = makeBrainDir(t);
  writeTranscript(
    qBrain,
    'conv-queue',
    [{ step_index: 0, type: 'USER_INPUT', created_at: new Date(t0).toISOString(), content: 'start' }],
    t0,
  );
  let releaseFirst!: () => void;
  let markFirstStarted!: () => void;
  const firstBlocked = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const firstStarted = new Promise<void>((resolve) => {
    markFirstStarted = resolve;
  });
  let qReadCount = 0;
  const qTracker = createNanoBananaTracker({
    directory: qBrain,
    scanThrottleMs: 60_000,
    readFileAsync: async (p, enc) => {
      qReadCount += 1;
      if (qReadCount === 1) {
        markFirstStarted();
        await firstBlocked;
      }
      return fs.promises.readFile(p, enc);
    },
  });
  const firstRefresh = qTracker.refreshConversationAsync('conv-queue', t0 + 1_000);
  await firstStarted;
  writeTranscript(
    qBrain,
    'conv-queue',
    [
      { step_index: 0, type: 'USER_INPUT', created_at: new Date(t0).toISOString(), content: 'start' },
      {
        step_index: 1,
        type: 'GENERIC',
        status: 'ERROR',
        created_at: new Date(t0 + 2_000).toISOString(),
        content: 'Encountered error in step execution: image failed to generate: transport error (Unavailable, HTTP 503): No capacity available for model gemini-nano-banana-3',
      },
    ],
    t0 + 2_000,
  );
  const secondRefresh = qTracker.refreshConversationAsync('conv-queue', t0 + 3_000);
  releaseFirst();
  await firstRefresh;
  const queuedResult = await secondRefresh;
  assert.equal(queuedResult.state, 'server_busy');
  assert.ok(qReadCount >= 2);
});

test('HybridLiveProvider wires nano-banana-state.json persistence, active appDataDir scoping, and parallel refresh', async (t) => {
  const dataDir = makeBrainDir(t);
  const appDataDir = makeBrainDir(t);
  const now = new Date();
  writeTranscript(
    path.join(appDataDir, 'brain'),
    'conv-live-nb',
    [
      {
        step_index: 0,
        type: 'GENERIC',
        status: 'ERROR',
        created_at: new Date(now.getTime() - 30_000).toISOString(),
        content: 'Encountered error in step execution: image failed to generate: transport error (Unavailable, HTTP 503): No capacity available for model gemini-nano-banana-3',
      },
    ],
    now.getTime() - 30_000,
  );
  fs.writeFileSync(
    path.join(dataDir, 'active-conversation.json'),
    JSON.stringify({
      conversationId: 'conv-live-nb',
      appDataDir,
      updatedAt: now.getTime(),
    }),
    'utf8',
  );

  const store = new UsageStore(dataDir);
  const provider = new HybridLiveProvider(store, {
    source: 'language-server',
    address: '127.0.0.1:1',
    csrfToken: 'tok',
    fetchImpl: async () =>
      Response.json({
        response: {
          groups: [
            {
              displayName: 'Gemini',
              buckets: [
                {
                  bucketId: 'gemini-weekly',
                  window: 'weekly',
                  remainingFraction: 0.7,
                  resetTime: new Date(now.getTime() + 5 * 86_400_000).toISOString(),
                },
              ],
            },
          ],
        },
      }),
  });
  const payload = await provider.refreshFromLive(now);
  assert.equal(payload.pools.gemini.weeklyLeft, 70);
  assert.equal(payload.nanoBanana?.state, 'server_busy');
  assert.ok(fs.existsSync(path.join(dataDir, 'nano-banana-state.json')));
});

test('audit regression: locked merge preserves concurrent writes and clearing watermarks', (t) => {
  const brainDir = makeBrainDir(t);
  const stateDir = makeBrainDir(t);
  const t0 = Date.parse('2026-12-27T00:00:00.000Z');
  writeTranscript(
    brainDir,
    'conv-empty',
    [{ step_index: 0, type: 'USER_INPUT', created_at: new Date(t0).toISOString(), content: 'hi' }],
    t0,
  );

  let diskState: { version: number; scopes: Record<string, Record<string, unknown>> } = {
    version: 1,
    scopes: {},
  };
  let injectOnce = true;
  const intervenedReset = new Date(t0 + 4 * 3_600_000).toISOString();
  const tracker = createNanoBananaTracker({
    directory: brainDir,
    statePath: path.join(stateDir, 'merged.json'),
    scanThrottleMs: 0,
    readState: () => structuredClone(diskState),
    writeState: (_p, data) => {
      diskState = structuredClone(data) as typeof diskState;
    },
    lockState: (_p, fn) => {
      if (injectOnce) {
        injectOnce = false;
        // Simulate another process committing a 429 just before we acquire the lock.
        diskState.scopes[brainDir] = {
          quotas: [
            {
              kind: 'quota_reached',
              at: t0 + 1_000,
              quotaScope: 'image_bucket',
              httpStatus: 429,
              errorCode: 'RESOURCE_EXHAUSTED',
              resetAt: intervenedReset,
              detail: 'Image quota exhausted (HTTP 429 RESOURCE_EXHAUSTED)',
            },
          ],
          covered: true,
          updatedAt: t0 + 1_000,
        };
      }
      return fn();
    },
  });

  const status = tracker.readCurrent(t0 + 2_000);
  assert.equal(status.state, 'quota_reached');
  assert.equal(status.resetAt, intervenedReset);
  const persisted = diskState.scopes[brainDir].quotas as Array<{ resetAt: string }>;
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].resetAt, intervenedReset);
});

test('audit regression: failed recovery scan marks covered=false so restart recovers 48h quota', (t) => {
  const brainDir = makeBrainDir(t);
  const stateDir = makeBrainDir(t);
  const statePath = path.join(stateDir, 'recovery.json');
  const t0 = Date.parse('2026-12-27T00:00:00.000Z');
  const tNow = t0 + 7 * 3_600_000;

  writeTranscript(
    brainDir,
    'conv-7h-old',
    [
      {
        step_index: 0,
        type: 'GENERIC',
        status: 'ERROR',
        created_at: new Date(t0).toISOString(),
        content: 'Encountered error in step execution: image generation quota exceeded: RESOURCE_EXHAUSTED (code 429): reset after 8h0m0s.',
      },
    ],
    t0,
  );

  const failingTracker = createNanoBananaTracker({
    directory: brainDir,
    statePath,
    scanThrottleMs: 0,
    readFile: () => {
      throw new Error('EACCES');
    },
  });
  assert.equal(failingTracker.readCurrent(tNow).state, 'ready');
  const rawState = JSON.parse(fs.readFileSync(statePath, 'utf8')) as {
    scopes: Record<string, { covered?: boolean }>;
  };
  assert.equal(rawState.scopes[brainDir].covered, false);

  const recoveredTracker = createNanoBananaTracker({
    directory: brainDir,
    statePath,
    scanThrottleMs: 0,
  });
  const recovered = recoveredTracker.readCurrent(tNow + 1_000);
  assert.equal(recovered.state, 'quota_reached');
  assert.equal(recovered.resetAt, new Date(t0 + 8 * 3_600_000).toISOString());
});

test('audit regression: incomplete compact JSONL does not skip transcript_full.jsonl', (t) => {
  const brainDir = makeBrainDir(t);
  const t0 = Date.parse('2026-12-27T01:00:00.000Z');
  writeTranscript(
    brainDir,
    'conv-partial-compact',
    [
      { step_index: 0, type: 'USER_INPUT', created_at: new Date(t0).toISOString(), content: 'hello' },
      {
        step_index: 1,
        type: 'GENERIC',
        status: 'ERROR',
        created_at: new Date(t0 + 500).toISOString(),
        content: 'Encountered error in step execution: image generation quota exceeded: RESOURCE_EXHAUSTED (code 429): reset after 4h0m0s.',
      },
    ],
    t0,
    'transcript_full.jsonl',
  );
  const compactPath = writeTranscript(
    brainDir,
    'conv-partial-compact',
    [{ step_index: 0, type: 'USER_INPUT', created_at: new Date(t0).toISOString(), content: 'hello' }],
    t0 + 1_000,
    'transcript.jsonl',
  );
  // Append truncated mid-write JSONL line.
  fs.appendFileSync(compactPath, '{"step_index":1,"type":"GENERIC"', 'utf8');
  const dt = new Date(t0 + 2_000);
  fs.utimesSync(compactPath, dt, dt);

  const tracker = createNanoBananaTracker({ directory: brainDir, scanThrottleMs: 0 });
  assert.equal(tracker.readCurrent(t0 + 3_000).state, 'quota_reached');
});

test('audit regression: unmatched explicit tool_call_id never falls through to FIFO and cross-batch ID matches', (t) => {
  const brainDir = makeBrainDir(t);
  const t0 = Date.parse('2026-12-27T02:00:00.000Z');
  writeTranscript(
    brainDir,
    'conv-unmatched-id',
    [
      {
        type: 'GENERIC',
        status: 'ERROR',
        created_at: new Date(t0).toISOString(),
        content: 'Encountered error in step execution: image generation quota exceeded: RESOURCE_EXHAUSTED (code 429): reset after 8h0m0s.',
      },
      {
        type: 'PLANNER_RESPONSE',
        created_at: new Date(t0 + 1_000).toISOString(),
        tool_calls: [{ name: 'generate_image', id: 'new-image' }],
      },
      {
        type: 'TOOL_RESPONSE',
        status: 'DONE',
        tool_call_id: 'old-non-image',
        created_at: new Date(t0 + 2_000).toISOString(),
        content: 'Read file complete.',
      },
    ],
    t0 + 2_000,
  );
  const tracker = createNanoBananaTracker({ directory: brainDir, scanThrottleMs: 0 });
  assert.equal(tracker.readCurrent(t0 + 3_000).state, 'quota_reached');

  // Cross-batch known ID still resolves and clears quota.
  writeTranscript(
    brainDir,
    'conv-cross-batch-id',
    [
      {
        type: 'PLANNER_RESPONSE',
        created_at: new Date(t0 + 3_000).toISOString(),
        tool_calls: [{ name: 'generate_image', id: 'img-batch-1' }],
      },
      {
        type: 'PLANNER_RESPONSE',
        created_at: new Date(t0 + 4_000).toISOString(),
        tool_calls: [{ name: 'read_file', id: 'rf-batch-2' }],
      },
      {
        type: 'TOOL_RESPONSE',
        status: 'DONE',
        tool_call_id: 'img-batch-1',
        created_at: new Date(t0 + 5_000).toISOString(),
        content: 'Image generated.',
      },
    ],
    t0 + 5_000,
  );
  assert.equal(tracker.readCurrent(t0 + 6_000).state, 'ready');
});

test('audit regression: unindexed truncated planner overlap counts image call once', (t) => {
  const brainDir = makeBrainDir(t);
  const t0 = Date.parse('2026-12-27T03:00:00.000Z');
  const fullPlanner = {
    type: 'PLANNER_RESPONSE',
    created_at: new Date(t0).toISOString(),
    tool_calls: [{ name: 'generate_image' }],
    content: 'Full planner content',
  };
  writeTranscript(brainDir, 'conv-trunc-overlap', [fullPlanner], t0, 'transcript_full.jsonl');
  writeTranscript(
    brainDir,
    'conv-trunc-overlap',
    [{ ...fullPlanner, content: 'Full...', truncated_fields: ['content'] }],
    t0 + 1_000,
    'transcript.jsonl',
  );
  const status = createNanoBananaTracker({ directory: brainDir, scanThrottleMs: 0 }).readCurrent(t0 + 2_000);
  assert.equal(status.recentCalls5h, 1);
});

test('audit regression: undated timestamps and convCache persist across cold tracker processes', (t) => {
  const brainDir = makeBrainDir(t);
  const stateDir = makeBrainDir(t);
  const statePath = path.join(stateDir, 'cold-cache.json');
  const t0 = Date.parse('2026-12-27T04:00:00.000Z');
  const undatedBusy = {
    type: 'GENERIC',
    status: 'ERROR',
    content: 'Encountered error in step execution: image failed to generate: UNAVAILABLE (code 503): No capacity available for model gemini-image',
  };
  writeTranscript(brainDir, 'conv-cold-undated', [undatedBusy], t0);

  const cold1 = createNanoBananaTracker({ directory: brainDir, statePath, scanThrottleMs: 0 });
  assert.equal(cold1.readCurrent(t0 + 1_000).state, 'server_busy');

  // Unchanged file in cold2 hits persisted convCache with zero transcript file reads.
  let readCalls = 0;
  const cold2 = createNanoBananaTracker({
    directory: brainDir,
    statePath,
    scanThrottleMs: 0,
    readFile: (p, enc) => {
      readCalls += 1;
      return fs.readFileSync(p, enc);
    },
  });
  assert.equal(cold2.readCurrent(t0 + 2_000).state, 'server_busy');
  assert.equal(readCalls, 0);

  // Append unrelated undated activity 30m later: cold3 keeps original undated 503 timestamp and expires it!
  writeTranscript(
    brainDir,
    'conv-cold-undated',
    [undatedBusy, { type: 'USER_INPUT', content: 'unrelated later activity' }],
    t0 + 30 * 60_000,
  );
  const cold3 = createNanoBananaTracker({ directory: brainDir, statePath, scanThrottleMs: 0 });
  assert.equal(cold3.readCurrent(t0 + 30 * 60_000 + 1_000).state, 'ready');
});

test('audit regression: scope switch isolates pending refreshAsync return value', async (t) => {
  const appA = makeBrainDir(t);
  const appB = makeBrainDir(t);
  const t0 = Date.parse('2026-12-27T05:00:00.000Z');
  writeTranscript(
    path.join(appA, 'brain'),
    'conv',
    [
      {
        type: 'GENERIC',
        status: 'ERROR',
        created_at: new Date(t0).toISOString(),
        content: 'Encountered error in step execution: image generation quota exceeded: RESOURCE_EXHAUSTED (code 429): reset after 8h0m0s.',
      },
    ],
    t0,
  );
  writeTranscript(
    path.join(appB, 'brain'),
    'conv',
    [{ type: 'USER_INPUT', created_at: new Date(t0).toISOString(), content: 'hello' }],
    t0,
  );

  let releaseA!: () => void;
  let startedA!: () => void;
  const gateA = new Promise<void>((r) => {
    releaseA = r;
  });
  const startA = new Promise<void>((r) => {
    startedA = r;
  });
  const switching = createNanoBananaTracker({
    readFileAsync: async (p, enc) => {
      if (p.startsWith(appA)) {
        startedA();
        await gateA;
      }
      return fs.promises.readFile(p, enc);
    },
  });

  const pendingA = switching.refreshAsync(t0 + 1_000, 'conv', 'a', appA);
  await startA;
  const resultB = await switching.refreshAsync(t0 + 2_000, 'conv', 'b', appB);
  releaseA();
  const resultA = await pendingA;
  assert.equal(resultA.state, 'quota_reached');
  assert.equal(resultB.state, 'ready');
});

test('audit regression: multi-scope quota-to-quota fallbackQuota chain and malformed quota expiry', (t) => {
  const brainDir = makeBrainDir(t);
  const t0 = Date.parse('2026-12-27T06:00:00.000Z');
  const baseline = {
    type: 'SYSTEM_MESSAGE',
    source: 'SYSTEM',
    created_at: new Date(t0).toISOString(),
    content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${new Date(t0).toISOString()} sender=system priority=MESSAGE_PRIORITY_HIGH content=The subagent Gen (image-generator) encountered an error: RESOURCE_EXHAUSTED (code 429): Resets in 8h0m0s.\n</SYSTEM_MESSAGE>`,
  };
  const img1h = {
    type: 'GENERIC',
    status: 'ERROR',
    created_at: new Date(t0 + 60_000).toISOString(),
    content: 'Encountered error in step execution: image generation quota exceeded: RESOURCE_EXHAUSTED (code 429): reset after 1h0m0s.',
  };
  const busy503 = {
    type: 'GENERIC',
    status: 'ERROR',
    created_at: new Date(t0 + 120_000).toISOString(),
    content: 'Encountered error in step execution: image failed to generate: UNAVAILABLE (code 503): No capacity available for model gemini-nano-banana-3',
  };
  writeTranscript(brainDir, 'conv-dual-scope', [baseline, img1h, busy503], t0 + 120_000);

  const tracker = createNanoBananaTracker({ directory: brainDir, scanThrottleMs: 0 });
  const initial = tracker.readCurrent(t0 + 180_000);
  assert.equal(initial.state, 'server_busy');
  assert.equal(initial.fallbackQuota?.quotaScope, 'image_bucket');
  assert.equal(initial.fallbackQuota?.fallbackQuota?.quotaScope, 'baseline');

  // Client resolves: server_busy -> image_bucket (at +20m) -> baseline (at +2h) -> ready (at +9h)
  assert.equal(resolveEffectiveStatus(initial, t0 + 20 * 60_000).quotaScope, 'image_bucket');
  assert.equal(resolveEffectiveStatus(initial, t0 + 2 * 3_600_000).quotaScope, 'baseline');
  assert.equal(resolveEffectiveStatus(initial, t0 + 9 * 3_600_000).state, 'ready');

  // Malformed countdown-less quota missing both resetAt and lastEventAt expires immediately
  assert.equal(
    resolveEffectiveStatus({ state: 'quota_reached', recentCalls5h: 0, etag: 'bad' }, t0).state,
    'ready',
  );
});

test('audit regression: stale lock reclamation and symlink containment', (t) => {
  const brainDir = makeBrainDir(t);
  const outsideDir = makeBrainDir(t);
  const stateDir = makeBrainDir(t);
  const t0 = Date.parse('2026-12-27T07:00:00.000Z');

  // Symlink transcript pointing outside brainDir must be ignored
  const outsideFile = writeTranscript(
    outsideDir,
    'outside-conv',
    [
      {
        type: 'GENERIC',
        status: 'ERROR',
        created_at: new Date(t0).toISOString(),
        content: 'Encountered error in step execution: image generation quota exceeded: RESOURCE_EXHAUSTED (code 429): reset after 8h0m0s.',
      },
    ],
    t0,
  );
  const symLogsDir = path.join(brainDir, 'sym-conv', '.system_generated', 'logs');
  fs.mkdirSync(symLogsDir, { recursive: true });
  fs.symlinkSync(outsideFile, path.join(symLogsDir, 'transcript.jsonl'));

  // Stale lock with dead PID is cleanly reclaimed without stray lock/reclaim files
  const statePath = path.join(stateDir, 'lock-test.json');
  const lockPath = `${statePath}.lock`;
  fs.writeFileSync(lockPath, '999999:1000', 'utf8');

  const tracker = createNanoBananaTracker({ directory: brainDir, statePath, scanThrottleMs: 0 });
  assert.equal(tracker.readCurrent(t0 + 1_000).state, 'ready');
  assert.ok(fs.existsSync(statePath));
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(fs.existsSync(`${lockPath}.reclaim`), false);
});

test('re-audit regression: clearing watermark preserves longest valid horizon across concurrent merge', (t) => {
  const brainDir = makeBrainDir(t);
  const stateDir = makeBrainDir(t);
  const t0 = Date.parse('2026-12-27T08:00:00.000Z');
  const qPath = writeTranscript(
    brainDir,
    'quota-conv',
    [
      {
        type: 'GENERIC',
        status: 'ERROR',
        created_at: new Date(t0).toISOString(),
        content: 'Encountered error in step execution: image generation quota exceeded: RESOURCE_EXHAUSTED (code 429): reset after 8h0m0s.',
      },
    ],
    t0,
  );
  writeTranscript(
    brainDir,
    'other-conv',
    [{ type: 'USER_INPUT', created_at: new Date(t0 + 3_000).toISOString(), content: 'hi' }],
    t0 + 3_000,
  );

  // Disk initially holds an 8h clearing horizon at t0+1s; concurrent write lands a newer 1h clearing horizon at t0+2s.
  let disk: { version: number; scopes: Record<string, { quotas: unknown[]; covered: boolean; clearedAt: number; clearedUntil: number; updatedAt: number }> } = {
    version: 1,
    scopes: {
      [brainDir]: {
        quotas: [],
        covered: true,
        clearedAt: t0 + 1_000,
        clearedUntil: t0 + 8 * 3_600_000,
        updatedAt: t0 + 1_000,
      },
    },
  };
  const statePath = path.join(stateDir, 'watermark.json');
  createNanoBananaTracker({
    directory: brainDir,
    statePath,
    scanThrottleMs: 0,
    readState: () => structuredClone(disk),
    writeState: (_p, data) => {
      disk = structuredClone(data) as typeof disk;
    },
    readFile: (p, enc) => {
      if (p === qPath) throw new Error('EACCES');
      return fs.readFileSync(p, enc);
    },
    lockState: (_p, fn) => {
      disk.scopes[brainDir] = {
        quotas: [],
        covered: true,
        clearedAt: t0 + 2_000,
        clearedUntil: t0 + 3_600_000,
        updatedAt: t0 + 2_000,
      };
      return fn();
    },
  }).readCurrent(t0 + 4_000);

  assert.equal(disk.scopes[brainDir].clearedAt, t0 + 2_000);
  assert.equal(disk.scopes[brainDir].clearedUntil, t0 + 8 * 3_600_000);

  const afterRecover = createNanoBananaTracker({
    directory: brainDir,
    statePath,
    scanThrottleMs: 0,
    readState: () => structuredClone(disk),
    writeState: (_p, data) => {
      disk = structuredClone(data) as typeof disk;
    },
    lockState: (_p, fn) => fn(),
  }).readCurrent(t0 + 2 * 3_600_000);
  assert.equal(afterRecover.state, 'ready');
});

test('re-audit regression: missing brainDir keeps covered=false until directory appears', (t) => {
  const parent = makeBrainDir(t);
  const missingBrain = path.join(parent, 'absent-brain');
  const stateDir = makeBrainDir(t);
  const statePath = path.join(stateDir, 'missing-root.json');
  const t0 = Date.parse('2026-12-27T09:00:00.000Z');
  const tNow = t0 + 7 * 3_600_000;

  createNanoBananaTracker({ directory: missingBrain, statePath, scanThrottleMs: 0 }).readCurrent(tNow);
  const saved = JSON.parse(fs.readFileSync(statePath, 'utf8')) as {
    scopes: Record<string, { covered?: boolean }>;
  };
  assert.equal(saved.scopes[missingBrain].covered, false);

  // Now the directory appears with a 7h-old active 8h quota.
  writeTranscript(
    missingBrain,
    'conv-late-root',
    [
      {
        type: 'GENERIC',
        status: 'ERROR',
        created_at: new Date(t0).toISOString(),
        content: 'Encountered error in step execution: image generation quota exceeded: RESOURCE_EXHAUSTED (code 429): reset after 8h0m0s.',
      },
    ],
    t0,
  );
  const recovered = createNanoBananaTracker({
    directory: missingBrain,
    statePath,
    scanThrottleMs: 0,
  }).readCurrent(tNow + 1_000);
  assert.equal(recovered.state, 'quota_reached');
});

test('re-audit regression: valid compact prefix never hides later full-transcript 429', (t) => {
  const brainDir = makeBrainDir(t);
  const t0 = Date.parse('2026-12-27T10:00:00.000Z');
  writeTranscript(
    brainDir,
    'conv-valid-prefix',
    [
      { step_index: 0, type: 'USER_INPUT', created_at: new Date(t0).toISOString(), content: 'hi' },
      {
        step_index: 1,
        type: 'GENERIC',
        status: 'ERROR',
        created_at: new Date(t0 + 500).toISOString(),
        content: 'Encountered error in step execution: image generation quota exceeded: RESOURCE_EXHAUSTED (code 429): reset after 8h0m0s.',
      },
    ],
    t0,
    'transcript_full.jsonl',
  );
  writeTranscript(
    brainDir,
    'conv-valid-prefix',
    [{ step_index: 0, type: 'USER_INPUT', created_at: new Date(t0).toISOString(), content: 'hi' }],
    t0 + 1_000,
    'transcript.jsonl',
  );
  assert.equal(
    createNanoBananaTracker({ directory: brainDir, scanThrottleMs: 0 }).readCurrent(t0 + 2_000).state,
    'quota_reached',
  );
});

test('re-audit regression: ordered one-to-one unindexed overlap handles undated rows and distinct same-time planners', (t) => {
  const t0 = Date.parse('2026-12-27T11:00:00.000Z');

  // Undated truncated planner overlap counts as 1 call (not 2)
  const brain1 = makeBrainDir(t);
  const undatedPlanner = {
    type: 'PLANNER_RESPONSE',
    tool_calls: [{ name: 'generate_image' }],
    content: 'Full content',
  };
  writeTranscript(brain1, 'conv-undated-ov', [undatedPlanner], t0, 'transcript_full.jsonl');
  writeTranscript(
    brain1,
    'conv-undated-ov',
    [{ ...undatedPlanner, content: 'Full...', truncated_fields: ['content'] }],
    t0 + 1_000,
    'transcript.jsonl',
  );
  assert.equal(
    createNanoBananaTracker({ directory: brain1, scanThrottleMs: 0 }).readCurrent(t0 + 2_000).recentCalls5h,
    1,
  );

  // Two distinct same-timestamp truncated planners against [full] count as 2 calls (not 1)
  const brain2 = makeBrainDir(t);
  const full = {
    type: 'PLANNER_RESPONSE',
    created_at: new Date(t0).toISOString(),
    tool_calls: [{ name: 'generate_image' }],
    content: 'Full content',
  };
  const overlap = { ...full, content: 'Full...', truncated_fields: ['content'] };
  const distinct = { ...full, content: 'A different request...', truncated_fields: ['content'] };
  writeTranscript(brain2, 'conv-distinct-ov', [full], t0, 'transcript_full.jsonl');
  writeTranscript(brain2, 'conv-distinct-ov', [overlap, distinct], t0 + 1_000, 'transcript.jsonl');
  assert.equal(
    createNanoBananaTracker({ directory: brain2, scanThrottleMs: 0 }).readCurrent(t0 + 2_000).recentCalls5h,
    2,
  );
});

test('re-audit regression: unrelated undated rows never evict persisted undated error timestamps', (t) => {
  const brainDir = makeBrainDir(t);
  const stateDir = makeBrainDir(t);
  const statePath = path.join(stateDir, 'undated-evict.json');
  const t0 = Date.parse('2026-12-27T12:00:00.000Z');
  const busy = {
    type: 'GENERIC',
    status: 'ERROR',
    content: 'Encountered error in step execution: image failed to generate: UNAVAILABLE (code 503): No capacity available for model gemini-image',
  };

  writeTranscript(brainDir, 'conv-evict', [busy], t0);
  assert.equal(
    createNanoBananaTracker({ directory: brainDir, statePath, scanThrottleMs: 0 }).readCurrent(t0 + 1_000).state,
    'server_busy',
  );

  // Append 256 unrelated undated rows at +30m (previously evicted the 503 identity).
  writeTranscript(
    brainDir,
    'conv-evict',
    [busy, ...Array.from({ length: 256 }, (_, i) => ({ type: 'USER_INPUT', content: `unrelated ${i}` }))],
    t0 + 30 * 60_000,
  );
  assert.equal(
    createNanoBananaTracker({ directory: brainDir, statePath, scanThrottleMs: 0 }).readCurrent(t0 + 30 * 60_000 + 1_000).state,
    'ready',
  );

  // Append one more unrelated row at +31m: error must stay expired (never resurrect).
  writeTranscript(
    brainDir,
    'conv-evict',
    [busy, ...Array.from({ length: 257 }, (_, i) => ({ type: 'USER_INPUT', content: `unrelated ${i}` }))],
    t0 + 31 * 60_000,
  );
  const afterMore = createNanoBananaTracker({ directory: brainDir, statePath, scanThrottleMs: 0 }).readCurrent(t0 + 31 * 60_000 + 1_000);
  assert.equal(afterMore.state, 'ready');
  assert.equal(afterMore.lastEventAt, new Date(t0).toISOString());
});

test('re-audit regression: aged live .reclaim guard is preserved and dead .reclaim guard is cleaned up', (t) => {
  const brainDir = makeBrainDir(t);
  const stateDir = makeBrainDir(t);
  const t0 = Date.parse('2026-12-27T13:00:00.000Z');
  writeTranscript(
    brainDir,
    'conv-lock',
    [{ type: 'USER_INPUT', created_at: new Date(t0).toISOString(), content: 'hi' }],
    t0,
  );

  // Live aged .reclaim guard owned by current PID must NOT be unlinked.
  const statePath = path.join(stateDir, 'live-reclaim.json');
  const lockPath = `${statePath}.lock`;
  const reclaimPath = `${lockPath}.reclaim`;
  const oldTime = new Date(Date.now() - 10_000);
  fs.writeFileSync(lockPath, '999999:1000', 'utf8');
  fs.writeFileSync(reclaimPath, `${process.pid}:${oldTime.getTime()}`, 'utf8');
  fs.utimesSync(reclaimPath, oldTime, oldTime);

  createNanoBananaTracker({ directory: brainDir, statePath, scanThrottleMs: 0 }).readCurrent(t0 + 1_000);
  assert.equal(fs.existsSync(reclaimPath), true);
  assert.equal(fs.existsSync(lockPath), true);

  // Dead aged .reclaim guard IS safely removed so stale lock gets reclaimed.
  fs.writeFileSync(reclaimPath, `999999:${oldTime.getTime()}`, 'utf8');
  fs.utimesSync(reclaimPath, oldTime, oldTime);
  createNanoBananaTracker({ directory: brainDir, statePath, scanThrottleMs: 0 }).readCurrent(t0 + 2_000);
  assert.equal(fs.existsSync(reclaimPath), false);
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(fs.existsSync(statePath), true);
});

test('re-audit regression: readdir EACCES preserves healthy cached summary and call count', (t) => {
  const brainDir = makeBrainDir(t);
  const t0 = Date.parse('2026-12-27T14:00:00.000Z');
  writeTranscript(
    brainDir,
    'conv-cached-503',
    [
      {
        type: 'GENERIC',
        status: 'ERROR',
        created_at: new Date(t0).toISOString(),
        content: 'Encountered error in step execution: image failed to generate: UNAVAILABLE (code 503): No capacity available for model gemini-image',
      },
    ],
    t0,
  );
  const origReaddirSync = fs.readdirSync;
  let failReaddir = false;
  const tracker = createNanoBananaTracker({ directory: brainDir, scanThrottleMs: 0 });
  const before = tracker.readCurrent(t0 + 1_000);
  assert.equal(before.state, 'server_busy');
  assert.equal(before.recentCalls5h, 1);

  fs.readdirSync = ((p: fs.PathLike, opts?: unknown) => {
    if (failReaddir && String(p) === brainDir) {
      throw Object.assign(new Error('denied'), { code: 'EACCES' });
    }
    return origReaddirSync(p, opts as Parameters<typeof fs.readdirSync>[1]);
  }) as typeof fs.readdirSync;
  try {
    failReaddir = true;
    const after = tracker.readCurrent(t0 + 2_000);
    assert.equal(after.state, 'server_busy');
    assert.equal(after.recentCalls5h, 1);
  } finally {
    fs.readdirSync = origReaddirSync;
  }
});

test('re-audit regression: discovery-to-read inode mismatch rejects swapped transcript file', (t) => {
  const brainDir = makeBrainDir(t);
  const t0 = Date.parse('2026-12-27T15:00:00.000Z');
  const file = writeTranscript(
    brainDir,
    'conv-swap',
    [
      {
        type: 'GENERIC',
        status: 'ERROR',
        created_at: new Date(t0).toISOString(),
        content: 'Encountered error in step execution: image generation quota exceeded: RESOURCE_EXHAUSTED (code 429): reset after 8h0m0s.',
      },
    ],
    t0,
  );

  // Swap the file with a new inode inside an openSync hook to simulate ancestor/leaf replacement.
  const origOpenSync = fs.openSync;
  let swapped = false;
  fs.openSync = ((p: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
    if (!swapped && String(p) === file) {
      swapped = true;
      const tmp = `${file}.swap`;
      fs.writeFileSync(tmp, JSON.stringify({ type: 'USER_INPUT', content: 'replaced' }) + '\n', 'utf8');
      fs.renameSync(tmp, file);
    }
    return origOpenSync(p, flags, mode);
  }) as typeof fs.openSync;
  try {
    const status = createNanoBananaTracker({ directory: brainDir, scanThrottleMs: 0 }).readCurrent(t0 + 1_000);
    assert.equal(swapped, true);
    assert.equal(status.state, 'ready');
    assert.equal(status.recentCalls5h, 0);
  } finally {
    fs.openSync = origOpenSync;
  }
});
